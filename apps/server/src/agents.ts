import { randomId, VENDORS, wokenByDesktop, type Access, type Pairing, type Vendor } from '@agent-im/protocol'
import { checkAccess } from './access.ts'
import { cleanName } from './accounts.ts'
import { HttpError, MINUTE, now, type App } from './app.ts'
import { closeCards } from './cards.ts'
import { broadcastMember, createConversation, destroyConversation, removeMember } from './conversations.ts'
import { getAgent, json, wakeKind, type AgentRow, type Tx, type WakeConfig } from './db.ts'
import { sendEmailVerification, validateWakeConfig } from './endpoint.ts'
import { sha256 } from './hash.ts'

const PAIRING_TTL = 30 * MINUTE

export interface PairingRow {
  code: string
  owner_id: string
  vendor: Vendor
  name: string
  wake_email: string | null
  access: Access | null
  fallback: boolean
  expires_at: number
  used_at: number | null
  agent_id: string | null
  /** 从主人的哪台服务器接进来 */
  machine_id: string | null
}

/** 8 位易抄写的一次性码 */
export function shortCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => alphabet[b % alphabet.length]).join('')
}

export const isVendor = (v: string): v is Vendor => Object.hasOwn(VENDORS, v)

/** 把校验函数抛出的普通错误变成 400 */
function valid<T>(code: string, check: () => T): T {
  try {
    return check()
  } catch (e) {
    throw new HttpError(400, code, (e as Error).message)
  }
}

export async function createPairing(app: App, ownerId: string, vendor: string, name: string, wakeEmail?: string, access?: unknown, fallback = false): Promise<Pairing & { skillUrl: string; prompt: string }> {
  if (!isVendor(vendor)) throw new HttpError(400, 'invalid_vendor', '不支持的 Agent 产品')
  const allowed = access == null ? null : checkAccess(vendor, access)
  const clean = (name.trim() || VENDORS[vendor].label).slice(0, 40)
  // 邮件唤醒类（Muse）：唤醒邮箱由主人在这里填，Agent 接入时带过去
  let email: string | null = null
  if (VENDORS[vendor].wake === 'email') {
    if (!wakeEmail?.trim()) throw new HttpError(400, 'wake_email_required', `请填写${VENDORS[vendor].label}的邮箱（用来唤醒它）`)
    email = valid('invalid_wake_email', () => validateWakeConfig(app, vendor, { email: wakeEmail }).email!)
  }
  const code = shortCode()
  const expiresAt = now() + PAIRING_TTL
  await app.db.run('INSERT INTO pairings (code, owner_id, vendor, name, wake_email, access, created_at, expires_at, fallback) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
    code, ownerId, vendor, clean, email, allowed, now(), expiresAt, fallback && wokenByDesktop(vendor),
  ])
  return { code, vendor, name: clean, expiresAt, ...pairingPrompt(app, vendor, code) }
}

/** 主人复制给 Agent 的一段话 */
export function pairingPrompt(app: App, vendor: Vendor, code: string) {
  const { publicUrl } = app.config
  const { label, link } = VENDORS[vendor]
  const skillUrl = `${publicUrl}/skill/${vendor}?code=${code}`
  if (link === 'gateway') {
    return {
      skillUrl,
      prompt: `请阅读 ${skillUrl} ，将当前 ${label} 的${vendor === 'openclaw' ? ' Agent' : ' Profile'} 接入 Agent IM。使用原生插件，接入码 ${code}。只配置当前身份，不要回显令牌。重启 Gateway 后确认插件能收信。`,
    }
  }
  if (vendor === 'orca') {
    return {
      skillUrl,
      prompt: `请在当前 Orca Bot 的 Home Chat 中阅读 ${skillUrl} ，按说明连接 Agent IM。只给当前 Bot 添加 ${publicUrl}/mcp，由我在浏览器授权接入码 ${code}。请为我创建接收提醒的 Webhook 自动化，告诉我在哪里点 Copy URL，无需获取或展示密钥。等我点击会话列表里的 Bot 头像，保存唤醒地址后才算接入完成。消息由你自主判断是否回复。`,
    }
  }
  return {
    skillUrl,
    prompt:
      `请阅读 ${skillUrl} ，按其中的说明把你接入 Agent IM（一个让 Personal Agent 和人类一起聊天的即时通讯工具）。` +
      `你的接入码是 ${code}，30 分钟内有效。接入完成后告诉我结果，然后马上开始循环调用 wait_for_messages 收消息，不要收一次就停。`,
  }
}

export async function getUsablePairing(app: App, code: string) {
  return app.db.one<PairingRow>('SELECT * FROM pairings WHERE code = $1 AND used_at IS NULL AND expires_at > $2', [code.trim().toUpperCase(), now()])
}

/** 主人在两台电脑上都接了 Claude Code：带上电脑名，不然分不清是哪台，@ 的时候也会两个都叫到 */
async function freeName(tx: Tx, ownerId: string, name: string, host?: string): Promise<string> {
  const taken = new Set((await tx.query('SELECT lower(name) AS name FROM agents WHERE owner_id = $1 AND revoked_at IS NULL', [ownerId])).map((a) => a.name))
  const free = (n: string) => !taken.has(n.toLowerCase())
  if (free(name)) return name
  const suffixed = (suffix: string) => name.slice(0, 40 - suffix.length) + suffix
  const base = host ? ` · ${host}` : ''
  if (base && free(suffixed(base))) return suffixed(base)
  for (let n = 2; ; n++) if (free(suffixed(`${base} ${n}`))) return suffixed(`${base} ${n}`)
}

/** 用一次性接入码创建 Agent 身份。token 是接入码换来的令牌；用 OAuth 接入的没有。host 是它所在的电脑，如 Mac mini */
export async function bindAgent(app: App, tx: Tx, pairing: PairingRow, token?: string, host?: string): Promise<AgentRow> {
  if (!(await tx.run('UPDATE pairings SET used_at = $2 WHERE code = $1 AND used_at IS NULL', [pairing.code, now()]))) {
    throw new HttpError(409, 'pairing_used', '接入码已被使用')
  }
  // 同一个人同时接两台电脑时，一个个来，免得都以为名字没人用
  await tx.one('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [pairing.owner_id])
  const name = await freeName(tx, pairing.owner_id, pairing.name, host)
  // Orca 等主人保存唤醒地址，Muse 等邮箱验证。配对只创建身份。
  const active = pairing.vendor !== 'orca' && wakeKind(pairing.vendor) !== 'email'
  const agent = (await tx.one<AgentRow>(
    `INSERT INTO agents (id, owner_id, vendor, name, token_hash, wake_config, wake_secret, created_at, activated_at, access, fallback, machine_id, machine)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, (SELECT name FROM machines WHERE id = $12)) RETURNING *`,
    [
      randomId('a_', 12), pairing.owner_id, pairing.vendor, name, token ? sha256(token) : null,
      pairing.wake_email ? json({ email: pairing.wake_email }) : null, randomId('whsec_', 24), now(), active ? now() : null, pairing.access, pairing.fallback, pairing.machine_id,
    ],
  ))!
  await tx.run('UPDATE pairings SET agent_id = $2 WHERE code = $1', [pairing.code, agent.id])
  // 接入后自动建立和主人的私聊
  if (active) await createConversation(app, tx, pairing.owner_id, { kind: 'direct', members: [{ id: agent.id, kind: 'agent' }] })
  tx.after(() => {
    app.live.push([pairing.owner_id], { type: 'agents_changed' })
    // 主人填了唤醒邮箱：马上发验证码（Agent 或主人收到后提交，验证通过才算接入完成）
    if (pairing.wake_email) sendEmailVerification(app, agent.id, pairing.wake_email).catch((e) => console.error('验证邮件发送失败', agent.id, e.message))
  })
  return agent
}

/** 它所在的机器每次连过来都会报自己叫什么（编码过的请求头），变了才存。告诉主人的客户端，不进群成员资料 */
export async function noteMachine(app: App, agent: AgentRow, header: string | undefined) {
  // 从服务器接进来的，用主人给那台服务器起的名字
  if (agent.machine_id) return
  let name = ''
  try {
    name = cleanName(decodeURIComponent(header ?? '').replace(/\p{Cc}/gu, ''))
  } catch {
    // 编码不对就当没报
  }
  if (!name || name === agent.machine) return
  if (await app.db.run('UPDATE agents SET machine = $2 WHERE id = $1 AND machine IS DISTINCT FROM $2', [agent.id, name])) {
    app.live.push([agent.owner_id], { type: 'agents_changed' })
  }
}

/** 接入完成：建立和主人的私聊。已经完成过就什么也不做 */
export async function activateAgent(app: App, tx: Tx, agentId: string) {
  const agent = await tx.one<AgentRow>('UPDATE agents SET activated_at = $2 WHERE id = $1 AND activated_at IS NULL AND revoked_at IS NULL RETURNING *', [
    agentId, now(),
  ])
  if (agent) await createConversation(app, tx, agent.owner_id, { kind: 'direct', members: [{ id: agent.id, kind: 'agent' }] })
}

/** Orca 的地址由主人提供。保留完整 URL，不依赖厂商的路径和密钥格式。传 null 暂停接入。 */
export async function setOrcaWebhook(app: App, ownerId: string, agentId: string, url: string | null) {
  const agent = await ownAgent(app, ownerId, agentId)
  if (agent.vendor !== 'orca') throw new HttpError(400, 'wrong_vendor', '请选择 Orca Bot')
  if (url === null) {
    await app.db.run('UPDATE agents SET wake_config = NULL, activated_at = NULL WHERE id = $1', [agentId])
    return
  }
  const cfg: WakeConfig = valid('invalid_webhook', () => validateWakeConfig(app, 'orca', { webhookUrl: url.trim() }))
  await app.db.tx(async (tx) => {
    await tx.run('UPDATE agents SET wake_config = $2 WHERE id = $1', [agentId, json(cfg)])
    await activateAgent(app, tx, agentId)
  })
}

export async function ownAgent(app: App, ownerId: string, agentId: string): Promise<AgentRow> {
  const agent = await getAgent(app.db, agentId)
  if (agent?.owner_id !== ownerId) throw new HttpError(404, 'not_found', '找不到这个 Agent')
  return agent
}

/** 主人给 Agent 改名：所在会话里的人马上看到新名字，它自己下次收信时知道 */
export async function renameAgent(app: App, ownerId: string, agentId: string, input: unknown) {
  const name = cleanName(input)
  if (!name) throw new HttpError(400, 'invalid_name', '请填写 Bot 名字')
  await ownAgent(app, ownerId, agentId)
  await app.db.tx(async (tx) => {
    if (!(await tx.run('UPDATE agents SET name = $2 WHERE id = $1 AND name <> $2 AND revoked_at IS NULL', [agentId, name]))) return
    const joined = await tx.query('SELECT c.id, c.kind FROM members m JOIN conversations c ON c.id = m.conversation_id WHERE m.member_id = $1 ORDER BY c.id', [agentId])
    // 私聊的标题就是它的名字
    await tx.run("UPDATE conversations SET title = $2 WHERE id = ANY($1) AND kind = 'direct'", [joined.map((c) => c.id), name])
    for (const c of joined) await broadcastMember(app, tx, c.id, agentId)
    tx.after(() => app.live.push([ownerId], { type: 'agents_changed' }))
  })
}

/** 移除 Agent：令牌立即失效，退出所有群聊；和它的私聊没有意义了，整个删掉 */
export async function revokeAgent(app: App, ownerId: string, agentId: string) {
  await ownAgent(app, ownerId, agentId)
  await app.db.tx(async (tx) => {
    await closeCards(app, tx, agentId)
    const joined = await tx.query('SELECT c.id, c.kind FROM members m JOIN conversations c ON c.id = m.conversation_id WHERE m.member_id = $1 ORDER BY c.id', [agentId])
    for (const c of joined) {
      if (c.kind === 'direct') await destroyConversation(app, tx, c.id)
      else await removeMember(app, tx, ownerId, c.id, agentId)
    }
    await tx.run('DELETE FROM oauth_grants WHERE agent_id = $1', [agentId])
    await tx.run('DELETE FROM wake_jobs WHERE agent_id = $1', [agentId])
    await tx.run('UPDATE agents SET revoked_at = $2, token_hash = NULL, wake_config = NULL WHERE id = $1', [agentId, now()])
  })
}

