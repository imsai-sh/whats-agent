import { randomId, type AttachmentRef, type EmailLogin } from '@agent-im/protocol'
import { getConnInfo } from '@hono/node-server/conninfo'
import { upgradeWebSocket } from '@hono/node-server'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie } from 'hono/cookie'
import { stream } from 'hono/streaming'
import type { WebSocket } from 'ws'
import { setAccess } from './access.ts'
import { cleanName, createSession, deleteSession, publicUser, renameUser, userFromSession } from './accounts.ts'
import { activateAgent, bindAgent, createPairing, getUsablePairing, ownAgent, pairingPrompt, placePairing, renameAgent, revokeAgent, setOrcaWebhook } from './agents.ts'
import { HttpError, type App } from './app.ts'
import { deleteAccount } from './delete-account.ts'
import { channelInfo, checkDesktopWake, clearChannel, finishDesktopWake, nextDesktopWake, setChannel, setFallback, setWakePrompt } from './desktop-wake.ts'
import { decide, requestStop } from './cards.ts'
import {
  addMember,
  conversationSummary,
  checkNotifyMode,
  createConversation,
  decideJoinRequest,
  deleteConversation,
  listConversations,
  listJoinRequests,
  memberConversation,
  removeMember,
  setNotifyMode,
  setTitle,
} from './conversations.ts'
import { agentInfo, hasFallback, isOnline, type AgentRow, type UserRow } from './db.ts'
import { verifyAppleLogin } from './apple-login.ts'
import { enabledProviders, finishBrowserLogin, PROVIDERS } from './browser-login.ts'
import { bindEmail, requestLoginCode, verifyEmailLogin } from './email-login.ts'
import { confirmEmailVerification, setWakeEmail, setWebhookAuthorization } from './endpoint.ts'
import { getFile, MAX_FILE, putFile } from './files.ts'
import { sha256 } from './hash.ts'
import { inboxKey } from './inbox.ts'
import { acceptInvite, createInvite } from './invites.ts'
import { createMeeting, endMeeting, enterMeeting, findMeeting, joinMeeting, listenMeeting, MAX_WAIT_SECONDS, seatFromToken, speak } from './meetings.ts'
import { hostName, readHost, renameHost, saveHost } from './hosts.ts'
import { joinMachine, listMachines, machineCommand, machineFromToken, operate, removeMachine, renameMachine, syncMachine } from './machines.ts'
import { append, history, markRead, openCardsBefore } from './messages.ts'
import { registerDevice } from './push.ts'
import { block, checkText, listBlocks, report, unblock } from './safety.ts'

/** 人类客户端用的 REST 接口和实时推送 */

const MAX_TEXT = 20_000

interface ApiEnv {
  Variables: { user: UserRow; token: string }
}

export function clientIp(app: App, c: Context): string {
  // 取最后一个：前面的都可能是客户端自己写的，只有最后一个是我们的代理加上的
  const forwarded = app.config.trustProxy ? c.req.header('X-Forwarded-For')?.split(',').at(-1)?.trim() : undefined
  return forwarded || getConnInfo(c).remote.address || 'unknown'
}

export function isSameOrigin(app: App, c: Context, origin: string) {
  return origin === new URL(c.req.url).origin || origin === app.config.publicUrl
}

/** 请求带的登录令牌。用 Cookie 的请求必须来自我们自己的页面，否则别的网站可以借浏览器冒充用户 */
function sessionToken(app: App, c: Context): string | undefined {
  const header = c.req.header('Authorization')
  if (header?.startsWith('Bearer ')) return header.slice(7)
  const socket = c.req.path === '/api/ws'
  const sid = getCookie(c, 'sid')
  if (!sid) return socket ? c.req.query('token') : undefined
  const origin = c.req.header('Origin')
  const mustMatch = origin || socket || !['GET', 'HEAD'].includes(c.req.method)
  if (mustMatch && !(origin && isSameOrigin(app, c, origin))) throw new HttpError(403, 'invalid_origin', '跨站请求被拒绝')
  return sid
}

async function body(c: Context): Promise<Record<string, any>> {
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'invalid_json', '请求内容应为 JSON 对象')
  return b
}

const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])
const memberOf = (m: any) => ({ id: String(m?.id), kind: m?.kind === 'agent' ? ('agent' as const) : ('human' as const) })
const seqOf = (v: unknown) => {
  const seq = Number(v)
  if (!Number.isSafeInteger(seq) || seq < 0 || seq >= 2 ** 31) throw new HttpError(400, 'invalid', '消息序号不正确')
  return seq
}

export function createApi(app: App) {
  const api = new Hono<ApiEnv>()
  const { db } = app

  api.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.code, message: err.message }, err.status as 400)
    console.error(c.req.method, c.req.path, err)
    return c.json({ error: 'internal', message: '服务器内部错误' }, 500)
  })
  const tooLarge = () => {
    throw new HttpError(413, 'too_large', '内容太大')
  }
  const small = bodyLimit({ maxSize: 512 * 1024, onError: tooLarge })
  const large = bodyLimit({ maxSize: MAX_FILE, onError: tooLarge })
  api.use('*', (c, next) => (c.req.path.endsWith('/attachments') ? large : small)(c, next))

  // ---------- 登录 ----------

  // iPhone App 登录前先问一下要不要显示邮箱登录
  api.get('/auth/methods', (c) => c.json({ email: !enabledProviders(app).length }))

  // 登录和绑定邮箱共用。带着登录状态来的是要绑定，见 /me/email
  api.post('/auth/email/request', async (c) => {
    const binding = !!(await userFromSession(app, sessionToken(app, c)))
    return c.json(await requestLoginCode(app, (await body(c)).email, clientIp(app, c), binding))
  })

  api.post('/auth/email/verify', async (c) => {
    const user = await verifyEmailLogin(app, (await body(c)) as EmailLogin)
    // 演示账号里缺了什么就补上
    if (user.email === app.config.review?.email) await app.review?.prepare()
    return c.json({ token: await createSession(db, user.id), user: publicUser(user) })
  })

  api.post('/auth/apple', async (c) => {
    const user = await verifyAppleLogin(app, await body(c))
    return c.json({ token: await createSession(db, user.id), user: publicUser(user) })
  })

  // iPhone App 去 Google 登录回来，用登录码和自己留着的凭据换登录状态，见 browser-login.ts
  api.post('/auth/browser', async (c) => {
    const { code, verifier } = await body(c)
    const { user } = await finishBrowserLogin(app, code, verifier)
    return c.json({ token: await createSession(db, user.id), user: publicUser(user) })
  })

  // ---------- Agent 用接入码换令牌 ----------

  /** 接入程序说：这个接入码给的是我这台机器上的哪个 Orca Bot */
  api.post('/agent/place', async (c) => {
    const b = await body(c)
    const pairing = await getUsablePairing(app, String(b.code ?? ''))
    if (!pairing) throw new HttpError(400, 'invalid_code', '接入码无效或已过期')
    const host = readHost(b.device, b.name)
    if (pairing.vendor !== 'orca' || !host || !b.id) throw new HttpError(400, 'bad_request', '参数不正确')
    await saveHost(db, pairing.owner_id, host, true)
    await placePairing(db, pairing.code, host.key, String(b.id))
    return c.json({ ok: true })
  })

  api.post('/agent/pair', async (c) => {
    const b = await body(c)
    const pairing = await getUsablePairing(app, String(b.code ?? ''))
    if (!pairing) throw new HttpError(400, 'invalid_code', '接入码无效或已过期')
    if (b.vendor && pairing.vendor !== b.vendor) throw new HttpError(400, 'wrong_vendor', '接入码与插件类型不匹配')
    const token = randomId('aim_', 32)
    const agent = await db.tx((tx) => bindAgent(app, tx, pairing, token, cleanName(b.host).slice(0, 20)))
    return c.json({
      token,
      agent_id: agent.id,
      name: agent.name,
      mcp_url: `${app.config.publicUrl}/mcp`,
      note: '令牌只显示这一次。添加 MCP 服务器时使用请求头 Authorization: Bearer <token>。',
    })
  })

  // ---------- Agent 参会 ----------

  // 正文就是名字或要说的话，不包 JSON：命令行 Agent 用 curl 发送时不用操心引号和换行怎么转义
  api.post('/meet/:code/join', async (c) => c.json(await joinMeeting(app, c.req.param('code'), await c.req.text(), clientIp(app, c))))

  api.post('/meet/:code/messages', async (c) => {
    const seat = await seatFromToken(app, c.req.param('code'), c.req.header('Authorization'))
    return c.json(await speak(app, seat, await c.req.text()))
  })

  api.get('/meet/:code/messages', async (c) => {
    const seat = await seatFromToken(app, c.req.param('code'), c.req.header('Authorization'))
    const after = seqOf(c.req.query('after') ?? 0)
    const wait = Math.min(Math.max(Number(c.req.query('wait') ?? 0) || 0, 0), MAX_WAIT_SECONDS) * 1000
    c.header('Cache-Control', 'no-store')
    if (!wait) return c.json(await listenMeeting(app, seat, after, 0, c.req.raw.signal))
    c.header('Content-Type', 'application/json; charset=utf-8')
    // 等待时间长，边等边写空白保持连接。JSON 前面的空白不影响解析
    return stream(c, async (s) => {
      const aborted = new AbortController()
      s.onAbort(() => aborted.abort())
      const page = await listenMeeting(app, seat, after, wait, aborted.signal, () => void s.write('\n'))
      await s.write(JSON.stringify(page))
    }, async (e, s) => {
      console.error('会议长轮询出错', e)
      await s.write(JSON.stringify({ error: 'internal', message: '服务器内部错误，请稍后再试' }))
    })
  })

  // ---------- 桌面版领取叫醒任务，用专门的令牌 ----------

  const waker = (c: Context) => c.req.header('Authorization')?.replace(/^Bearer /, '') ?? ''
  api.post('/desktop-wake/next', async (c) => c.json(await nextDesktopWake(app, waker(c), c.req.raw.signal)))
  api.post('/desktop-wake/check', async (c) => c.json(await checkDesktopWake(app, waker(c), String((await body(c)).id ?? ''))))
  api.post('/desktop-wake/done', async (c) => {
    const b = await body(c)
    await finishDesktopWake(app, waker(c), String(b.id ?? ''), { busy: b.busy === true, ...(b.error == null ? {} : { error: String(b.error) }) })
    return c.json({ ok: true })
  })

  // ---------- 云服务器上的常驻程序 ----------

  api.post('/machine/join', async (c) => c.json(await joinMachine(app, await body(c))))
  api.post('/machine/sync', async (c) => {
    const machine = await machineFromToken(app, c.req.header('Authorization'))
    return c.json(await syncMachine(app, machine, await body(c), c.req.raw.signal))
  })
  api.get('/machine/check', async (c) => {
    await machineFromToken(app, c.req.header('Authorization'))
    return c.json({ ok: true })
  })
  /** 在服务器上自己退出 */
  api.post('/machine/leave', async (c) => {
    const machine = await machineFromToken(app, c.req.header('Authorization'))
    await removeMachine(app, machine.owner_id, machine.id)
    return c.json({ ok: true })
  })

  // ---------- 以下需要登录 ----------

  api.use('*', async (c, next) => {
    const token = sessionToken(app, c)
    const user = await userFromSession(app, token)
    if (!user || !token) throw new HttpError(401, 'unauthorized', '请先登录')
    // 其他标签页切换账号后，旧页面不得以新身份读写数据
    const expected = c.req.header('X-Agent-User') ?? c.req.query('user')
    if (expected && expected !== user.id) throw new HttpError(401, 'session_changed', '账号已切换')
    c.header('Cache-Control', 'private, no-store')
    c.set('user', user)
    c.set('token', token)
    await next()
  })

  // 邮箱和登录方式只给本人看
  api.get('/me', async (c) => {
    const { user } = c.var
    const { email, apple_id: apple, google_id: google } = user
    // 只能在 iPhone 上登录的账号，接 Bot、上电脑之前要先绑一个邮箱
    const phoneOnly = !email && !(google && PROVIDERS.google.clientId(app)) && !(apple && PROVIDERS.apple.clientId(app))
    return c.json({ user: publicUser(user), email, apple: !!apple, google: !!google, phoneOnly, ...(apple && app.config.appleKey ? { appleRevoke: true } : {}) })
  })
  api.post('/me/email', async (c) => c.json({ email: (await bindEmail(app, c.var.user.id, (await body(c)) as EmailLogin)).email }))
  api.patch('/me', async (c) => {
    const { displayName } = await body(c)
    checkText(app, displayName)
    return c.json({ user: publicUser(await renameUser(app, c.var.user.id, displayName)) })
  })

  /** 删除账号。用苹果账号登录的，App 带来一个新的授权码，用来撤销苹果那边的授权 */
  api.delete('/me', async (c) => {
    const { appleCode } = (await c.req.json().catch(() => ({}))) as { appleCode?: unknown }
    await deleteAccount(app, c.var.user, typeof appleCode === 'string' ? appleCode : undefined)
    if (getCookie(c, 'sid') === c.var.token) deleteCookie(c, 'sid', { path: '/' })
    return c.json({ ok: true })
  })

  // ---------- 拉黑、举报 ----------

  api.get('/blocks', async (c) => c.json({ users: await listBlocks(app, c.var.user.id) }))
  api.post('/blocks', async (c) => {
    await block(app, c.var.user.id, String((await body(c)).userId ?? ''))
    return c.json({ ok: true })
  })
  api.delete('/blocks/:id', async (c) => {
    await unblock(app, c.var.user.id, c.req.param('id'))
    return c.json({ ok: true })
  })
  api.post('/reports', async (c) => {
    const b = await body(c)
    await report(app, c.var.user, {
      conversationId: String(b.conversationId ?? ''),
      ...(b.seq == null ? {} : { seq: seqOf(b.seq) }),
      ...(b.memberId == null ? {} : { memberId: String(b.memberId) }),
      reason: String(b.reason ?? ''),
    })
    return c.json({ ok: true })
  })

  /** 手机登记推送。告诉它我们会不会推，不会的话它自己在后台弹本地通知 */
  api.post('/me/device', async (c) => {
    await registerDevice(app, c.var.user.id, sha256(c.var.token), await body(c))
    return c.json({ push: !!app.apns })
  })

  api.post('/auth/logout', async (c) => {
    await deleteSession(app, c.var.token)
    if (getCookie(c, 'sid') === c.var.token) deleteCookie(c, 'sid', { path: '/' })
    return c.json({ ok: true })
  })

  api.get('/users/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim().toLowerCase()
    if (!q) return c.json({ users: [] })
    const users = await db.query<UserRow & Record<string, unknown>>(
      'SELECT * FROM users WHERE (strpos(username, $1) > 0 OR strpos(lower(display_name), $1) > 0) AND id <> $2 AND NOT EXISTS (SELECT 1 FROM blocks WHERE (user_id = $2 AND blocked_id = users.id) OR (user_id = users.id AND blocked_id = $2)) ORDER BY created_at LIMIT 20',
      [q, c.var.user.id],
    )
    return c.json({ users: users.map(publicUser) })
  })

  /** 某个用户公开的 Agent 列表（用于把别人的 Agent 拉进群） */
  api.get('/users/:id/agents', async (c) => {
    const agents = await db.query<AgentRow & { owner_name: string }>(
      `SELECT a.*, u.display_name AS owner_name FROM agents a JOIN users u ON u.id = a.owner_id
        WHERE (a.owner_id = $1 OR u.username = $1) AND a.revoked_at IS NULL AND a.activated_at IS NOT NULL ORDER BY a.created_at`,
      [c.req.param('id')],
    )
    return c.json({ agents: agents.map((a) => agentInfo(a, a.owner_name)) })
  })

  // ---------- 我的 Agent ----------

  api.get('/agents', async (c) => {
    const agents = await db.query<AgentRow & { machine: string | null }>(`SELECT a.*, ${hostName('a')} AS machine FROM agents a WHERE owner_id = $1 AND revoked_at IS NULL ORDER BY created_at`, [
      c.var.user.id,
    ])
    const desktopWake = await channelInfo(app, c.var.user.id)
    return c.json({
      ...(desktopWake ? { desktopWake } : {}),
      machines: await listMachines(app, c.var.user.id),
      agents: agents.map((a) => {
        const cfg = a.wake_config ?? {}
        return {
          ...agentInfo(a, c.var.user.display_name),
          online: isOnline(app.live.waiting(inboxKey(a.id)), a.last_poll_at),
          ...(a.machine ? { machine: a.machine } : {}),
          ...(a.local_id ? { localId: a.local_id } : {}),
          ...(cfg.email ? { wakeEmail: cfg.email } : {}),
          ...(hasFallback(a, desktopWake?.via) ? { wakeConfigured: true } : {}),
          ...(a.fallback ? { fallback: true } : {}),
          ...(a.wake_prompt ? { wakePrompt: a.wake_prompt } : {}),
          // 地址里可能带密钥：只告诉主人是哪个网站，用哈希标识具体是哪个地址
          ...(a.vendor !== 'orca' && cfg.webhookUrl
            ? { webhook: { origin: new URL(cfg.webhookUrl).origin, version: sha256(cfg.webhookUrl), authorized: !!cfg.webhookAuthorization } }
            : {}),
        }
      }),
    })
  })

  api.patch('/agents/:id', async (c) => {
    const b = await body(c)
    const [me, id] = [c.var.user.id, c.req.param('id')]
    if (b.access === undefined || b.name !== undefined) await renameAgent(app, me, id, b.name)
    if (b.access !== undefined) await setAccess(app, me, id, b.access, b.blocked ? { conversationId: String(b.blocked.conversationId), seq: seqOf(b.blocked.seq) } : undefined)
    return c.json({ ok: true })
  })

  /** 给它所在的机器起名字，那台机器上的 Bot 都跟着变 */
  api.patch('/agents/:id/machine', async (c) => {
    const agent = await ownAgent(app, c.var.user.id, c.req.param('id'))
    await renameHost(app, c.var.user.id, agent.host, (await body(c)).name)
    return c.json({ ok: true })
  })

  api.delete('/agents/:id', async (c) => {
    await revokeAgent(app, c.var.user.id, c.req.param('id'))
    return c.json({ ok: true })
  })

  api.post('/agents/:id/wake-auth', async (c) => {
    const b = await body(c)
    const value = b.clear === true ? null : typeof b.authorization === 'string' ? b.authorization.trim() : ''
    if (value === '') throw new HttpError(400, 'bad_request', '请填写认证密钥')
    if (!b.version) throw new HttpError(400, 'bad_request', '请重新打开 Bot 设置确认回调地址')
    await setWebhookAuthorization(app, c.var.user.id, c.req.param('id'), value, String(b.version))
    return c.json({ ok: true })
  })

  api.post('/agents/:id/orca-webhook', async (c) => {
    const b = await body(c)
    await setOrcaWebhook(app, c.var.user.id, c.req.param('id'), b.clear === true ? null : String(b.url ?? ''))
    return c.json({ ok: true })
  })

  /** 守护 Agent。令牌只在这里出现一次，换一台电脑设置就换掉 */
  api.post('/desktop-wake', async (c) => {
    const b = await body(c)
    if (b.clear !== true) return c.json(await setChannel(app, c.var.user.id, b.via, cleanName(b.host)))
    await clearChannel(app, c.var.user.id)
    return c.json({ ok: true })
  })

  /** 守不守护这个 Bot */
  api.post('/agents/:id/fallback', async (c) => {
    const agent = await ownAgent(app, c.var.user.id, c.req.param('id'))
    await setFallback(app, agent, (await body(c)).on === true)
    return c.json({ ok: true })
  })

  /** 守护这个 Bot 的提示词。传空的恢复默认 */
  api.post('/agents/:id/wake-prompt', async (c) => {
    await setWakePrompt(app, await ownAgent(app, c.var.user.id, c.req.param('id')), (await body(c)).prompt)
    return c.json({ ok: true })
  })

  /** 主人填写 / 修改邮件唤醒类 Agent 的唤醒邮箱；没验证过就发验证码（也用来重发） */
  api.post('/agents/:id/wake-email', async (c) => {
    const agent = await ownAgent(app, c.var.user.id, c.req.param('id'))
    return c.json(await setWakeEmail(app, agent.id, String((await body(c)).email ?? '')))
  })

  /** 主人填写唤醒邮箱收到的验证码；通过后接入完成 */
  api.post('/agents/:id/wake-email/confirm', async (c) => {
    const agent = await ownAgent(app, c.var.user.id, c.req.param('id'))
    const { code } = await body(c)
    await confirmEmailVerification(app, agent.id, String(code ?? '')).catch((e) => {
      throw new HttpError(400, 'bad_code', (e as Error).message)
    })
    await db.tx((tx) => activateAgent(app, tx, agent.id))
    return c.json({ ok: true })
  })

  api.get('/agents/:id/wake-log', async (c) => {
    const agent = await ownAgent(app, c.var.user.id, c.req.param('id'))
    return c.json({ log: await db.query('SELECT kind, target, status, detail, created_at FROM wake_log WHERE agent_id = $1 ORDER BY id DESC LIMIT 50', [agent.id]) })
  })

  // ---------- 我的服务器 ----------

  api.post('/machines', async (c) => c.json(await machineCommand(app, c.var.user.id)))
  api.patch('/machines/:id', async (c) => {
    await renameMachine(app, c.var.user.id, c.req.param('id'), (await body(c)).name)
    return c.json({ ok: true })
  })
  api.delete('/machines/:id', async (c) => {
    await removeMachine(app, c.var.user.id, c.req.param('id'))
    return c.json({ ok: true })
  })

  /** 开关上面的 Agent。装插件要等几分钟，边等边写空白保持连接，JSON 前面的空白不影响解析 */
  api.post('/machines/:id/agents', async (c) => {
    const [me, id, input] = [c.var.user.id, c.req.param('id'), await body(c)]
    c.header('Content-Type', 'application/json; charset=utf-8')
    return stream(c, async (s) => {
      const beat = setInterval(() => void s.write('\n'), 10_000)
      const result = await operate(app, me, id, input)
        .catch((e) => {
          if (e instanceof HttpError) return { error: e.message }
          console.error('没能开关服务器上的 Agent', e)
          return { error: '服务器内部错误，请稍后再试' }
        })
        .finally(() => clearInterval(beat))
      await s.write(JSON.stringify(result))
    })
  })

  api.post('/pairings', async (c) => {
    const b = await body(c)
    return c.json(await createPairing(app, c.var.user.id, String(b.vendor ?? ''), String(b.name ?? ''), b.wakeEmail == null ? undefined : String(b.wakeEmail), b.access, b.fallback === true))
  })

  api.get('/pairings', async (c) => {
    const rows = await db.query(
      `SELECT code, vendor, name, expires_at AS "expiresAt", used_at AS "usedAt", agent_id AS "agentId"
         FROM pairings WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [c.var.user.id],
    )
    return c.json({ pairings: rows.map((p) => ({ ...p, ...(p.usedAt ? {} : pairingPrompt(app, p.vendor, p.code)) })) })
  })

  // ---------- 会话 ----------

  api.get('/conversations', async (c) => c.json({ conversations: await listConversations(app, c.var.user.id) }))

  api.post('/conversations', async (c) => {
    const b = await body(c)
    checkText(app, b.title)
    const r = await db.tx((tx) =>
      createConversation(app, tx, c.var.user.id, {
        kind: b.kind === 'direct' ? 'direct' : 'group',
        ...(b.title ? { title: String(b.title) } : {}),
        ...(b.notifyMode != null ? { notifyMode: checkNotifyMode(b.notifyMode) } : {}),
        members: Array.isArray(b.members) ? b.members.map(memberOf) : [],
      }),
    )
    return c.json({ conversation: await conversationSummary(app, r.id, c.var.user.id), pending: r.pending })
  })

  api.get('/conversations/:id', async (c) => {
    const id = c.req.param('id')
    await memberConversation(db, id, c.var.user.id)
    return c.json({ conversation: await conversationSummary(app, id, c.var.user.id) })
  })

  api.patch('/conversations/:id', async (c) => {
    const id = c.req.param('id')
    const b = await body(c)
    await memberConversation(db, id, c.var.user.id)
    checkText(app, b.title)
    if (b.title != null) await db.tx((tx) => setTitle(app, tx, c.var.user.id, id, b.title))
    if (b.notifyMode != null) await db.tx((tx) => setNotifyMode(app, tx, c.var.user.id, id, b.notifyMode))
    return c.json({ conversation: await conversationSummary(app, id, c.var.user.id) })
  })

  api.delete('/conversations/:id', async (c) => {
    await db.tx((tx) => deleteConversation(app, tx, c.var.user.id, c.req.param('id')))
    return c.json({ ok: true })
  })

  api.post('/conversations/:id/members', async (c) => {
    const member = memberOf(await body(c))
    return c.json(await db.tx((tx) => addMember(app, tx, c.var.user.id, c.req.param('id'), member)))
  })

  api.delete('/conversations/:id/members/:memberId', async (c) => {
    await db.tx((tx) => removeMember(app, tx, c.var.user.id, c.req.param('id'), c.req.param('memberId')))
    return c.json({ ok: true })
  })

  // ---------- 会议 ----------

  api.post('/meetings', async (c) => {
    const { title } = await body(c)
    checkText(app, title)
    const id = await db.tx((tx) => createMeeting(app, tx, c.var.user.id, title))
    return c.json({ conversation: await conversationSummary(app, id, c.var.user.id) })
  })

  /** 人凭会议号进去旁观 */
  api.post('/meetings/enter', async (c) => {
    // 横线不写、写成空格都认
    const code = String((await body(c)).code ?? '').trim().toLowerCase().replace(/^(\d{3})[\s-]*(\d{3})[\s-]*(\d{3})$/, '$1-$2-$3')
    const { id } = await findMeeting(app, code, clientIp(app, c))
    await db.tx((tx) => enterMeeting(app, tx, id, c.var.user))
    return c.json({ conversation: await conversationSummary(app, id, c.var.user.id) })
  })

  api.post('/meetings/:id/end', async (c) => {
    await db.tx((tx) => endMeeting(app, tx, c.var.user.id, c.req.param('id')))
    return c.json({ ok: true })
  })

  // ---------- 消息 ----------

  api.get('/conversations/:id/messages', async (c) => {
    const id = c.req.param('id')
    await memberConversation(db, id, c.var.user.id)
    const { before, after, limit } = c.req.query()
    const messages = await history(db, id, {
      ...(before ? { before: seqOf(before) } : {}),
      ...(after ? { after: seqOf(after) } : {}),
      limit: Number(limit ?? 50) || 50,
    })
    // 取最新一页时，把更早的、还没结束的卡片也带上，不然主人看不到有事在等他
    const first = messages[0]?.seq ?? 1
    return c.json({ messages, open: before || after || first <= 1 ? [] : await openCardsBefore(db, id, first) })
  })

  api.post('/conversations/:id/messages', async (c) => {
    const id = c.req.param('id')
    const conv = await memberConversation(db, id, c.var.user.id)
    const b = await body(c)
    const text = String(b.text ?? '')
    checkText(app, text)
    if (typeof b.id !== 'string' || !/^m_[\w-]{8,64}$/.test(b.id)) throw new HttpError(400, 'invalid_message', '消息 ID 不正确')
    if (text.length > MAX_TEXT) throw new HttpError(413, 'too_large', `消息太长（最多 ${MAX_TEXT} 字）`)
    const attachments = await checkAttachments(id, b.attachments)
    if (conv.kind === 'meeting' && attachments.length) throw new HttpError(400, 'invalid_message', '会议里暂时只能发文字')
    if (!text.trim() && !attachments.length) throw new HttpError(400, 'invalid_message', '消息不能为空')
    const message = await db.tx((tx) =>
      append(app, tx, {
        id: b.id,
        conversationId: id,
        senderId: c.var.user.id,
        senderKind: 'human',
        mentions: strings(b.mentions),
        body: { text, ...(attachments.length ? { attachments } : {}) },
      }),
    )
    return c.json({ message })
  })

  /** 附件必须是先传到这个会话里的；大小以实际收到的为准 */
  async function checkAttachments(conversationId: string, raw: unknown): Promise<AttachmentRef[]> {
    const refs: any[] = Array.isArray(raw) ? raw.slice(0, 20) : []
    if (!refs.length) return []
    const ids = refs.flatMap((r) => [String(r?.id), ...(r?.thumb ? [String(r.thumb.id)] : [])])
    const rows = await db.query('SELECT id, octet_length(data) AS size FROM attachments WHERE conversation_id = $1 AND id = ANY($2)', [conversationId, ids])
    const sizes = new Map(rows.map((r) => [r.id as string, r.size as number]))
    if (ids.some((x) => !sizes.has(x))) throw new HttpError(400, 'invalid_attachment', '附件不存在，请重新上传')
    return refs.map((r) => ({
      id: String(r.id),
      name: String(r.name || '文件').slice(0, 200),
      mime: String(r.mime || 'application/octet-stream').slice(0, 100),
      size: sizes.get(String(r.id))!,
      ...(r.thumb ? { thumb: { id: String(r.thumb.id), w: Number(r.thumb.w) || 0, h: Number(r.thumb.h) || 0 } } : {}),
    }))
  }

  api.post('/conversations/:id/read', async (c) => {
    const id = c.req.param('id')
    const conv = await memberConversation(db, id, c.var.user.id)
    const seq = Math.min(seqOf((await body(c)).seq), conv.last_seq)
    await db.tx((tx) => markRead(app, tx, id, c.var.user.id, seq))
    return c.json({ ok: true })
  })

  api.post('/conversations/:id/messages/:seq/decision', async (c) => {
    const { choice } = await body(c)
    await decide(app, c.var.user.id, c.req.param('id'), seqOf(c.req.param('seq')), String(choice))
    return c.json({ ok: true })
  })

  api.post('/conversations/:id/messages/:seq/stop', async (c) => {
    await requestStop(app, c.var.user.id, c.req.param('id'), seqOf(c.req.param('seq')))
    return c.json({ ok: true })
  })

  api.post('/conversations/:id/attachments', async (c) => {
    const id = c.req.param('id')
    await memberConversation(db, id, c.var.user.id)
    const data = new Uint8Array(await c.req.arrayBuffer())
    if (!data.length) throw new HttpError(400, 'empty', '文件是空的')
    return c.json({ id: await putFile(db, id, c.var.user.id, data) })
  })

  api.get('/conversations/:id/attachments/:attId', async (c) => {
    const id = c.req.param('id')
    await memberConversation(db, id, c.var.user.id)
    const data = await getFile(db, id, c.req.param('attId'))
    if (!data) throw new HttpError(404, 'not_found', '附件不存在')
    // 内容是用户传的：不告诉浏览器类型，直接打开也只会下载，不会在我们的域名下执行
    return c.body(new Uint8Array(data), 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    })
  })

  // ---------- 入群审批、邀请 ----------

  api.get('/join-requests', async (c) => c.json({ requests: await listJoinRequests(app, c.var.user.id) }))

  api.post('/join-requests/:id', async (c) => {
    const { decision } = await body(c)
    // 只认明确的 approve / reject，参数写错不能被静默当成拒绝（或批准）
    if (decision !== 'approve' && decision !== 'reject') throw new HttpError(400, 'bad_request', 'decision 必须是 approve 或 reject')
    return c.json({ request: await db.tx((tx) => decideJoinRequest(app, tx, c.var.user.id, c.req.param('id'), decision === 'approve')) })
  })

  api.post('/invites', async (c) => {
    const { conversationId } = await body(c)
    return c.json(await createInvite(app, c.var.user.id, conversationId ? String(conversationId) : null))
  })

  api.post('/invites/:code/accept', async (c) =>
    c.json({ conversationId: await db.tx((tx) => acceptInvite(app, tx, c.req.param('code'), c.var.user.id)) }),
  )

  // ---------- 实时推送 ----------

  api.get(
    '/ws',
    upgradeWebSocket((c) => {
      const { user, token } = c.var as ApiEnv['Variables']
      return { onOpen: (_e, ws) => app.live.addSocket(user.id, sha256(token), ws.raw as WebSocket) }
    }),
  )

  return api
}
