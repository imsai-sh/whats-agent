import { DAY, HttpError, now, type App } from './app.ts'
import { getAgent, json, type WakeConfig } from './db.ts'
import { safeEqual, sha256 } from './hash.ts'
import { checkOutboundUrl } from './outbound.ts'
import { adapterFor } from './vendors.ts'
import { maskTarget, wakeLog } from './wake.ts'

/** 唤醒地址的设置：Webhook 地址和认证头、唤醒邮箱和它的验证 */

export function validateWakeConfig(app: App, vendor: string, input: WakeConfig): WakeConfig {
  const adapter = adapterFor(vendor)
  if (adapter.wake === 'none') throw new Error('这个产品没有可以从外部唤醒的入口，不需要调用 set_wake_endpoint')
  if (adapter.wake === 'webhook') {
    if (!input.webhookUrl) throw new Error('该产品通过 Webhook 唤醒，请提供 webhook_url')
    const cfg: WakeConfig = { webhookUrl: checkOutboundUrl(app, input.webhookUrl).toString() }
    // 兼容直接粘贴整行请求头（"Authorization: Bearer xxx"）
    const auth = input.webhookAuthorization?.trim().replace(/^authorization\s*:\s*/i, '')
    if (auth) {
      if (auth.length > 4096 || /[\r\n]/.test(auth)) throw new Error('webhook_authorization 格式不正确')
      // 只给了密钥本身时，按 Bearer 处理
      cfg.webhookAuthorization = /\s/.test(auth) ? auth : `Bearer ${auth}`
    }
    return cfg
  }
  const email = input.email?.trim()
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('该产品通过邮件唤醒，请提供有效的 email')
  return { email }
}

/**
 * Agent 重新上报唤醒地址时合并配置：地址没变、这次又没带认证头，就保留之前的认证头
 * （认证头可能是主人在官网手动填的，Agent 自己拿不到明文）；邮箱没变就保留验证结果。
 */
export function mergeWakeConfig(prev: WakeConfig | null, next: WakeConfig): WakeConfig {
  if (next.email && prev?.emailVerifiedAt && sameEmail(prev.email, next.email)) {
    return { ...next, emailVerifiedAt: prev.emailVerifiedAt }
  }
  if (next.webhookUrl && !next.webhookAuthorization && prev?.webhookAuthorization && prev.webhookUrl === next.webhookUrl) {
    return { ...next, webhookAuthorization: prev.webhookAuthorization }
  }
  return next
}

/** 主人在 Bot 设置里填写 / 清除 Webhook 认证头（有些 Agent 平台不允许 Agent 自己读出密钥） */
export async function setWebhookAuthorization(app: App, ownerId: string, agentId: string, value: string | null, version: string) {
  const agent = await getAgent(app.db, agentId)
  if (!agent || agent.owner_id !== ownerId) throw new HttpError(404, 'not_found', '找不到这个 Agent')
  if (agent.vendor === 'orca') throw new HttpError(400, 'wrong_vendor', '请通过 Orca 专用入口更新完整 Webhook 地址')
  if (adapterFor(agent.vendor).wake !== 'webhook') throw new HttpError(400, 'bad_request', '这个 Agent 不通过 Webhook 唤醒，不需要认证密钥')
  const cfg: WakeConfig = agent.wake_config ?? {}
  if (!cfg.webhookUrl) throw new HttpError(400, 'bad_request', '它还没上报 Webhook 地址：先让 Agent 调用 set_wake_endpoint，再来填密钥')
  const changed = new HttpError(409, 'endpoint_changed', '回调地址已变更，请重新打开 Bot 设置并确认地址')
  if (version !== sha256(cfg.webhookUrl)) throw changed
  let next: WakeConfig
  if (value?.trim()) {
    try {
      next = validateWakeConfig(app, agent.vendor, { webhookUrl: cfg.webhookUrl, webhookAuthorization: value })
    } catch (e) {
      throw new HttpError(400, 'bad_request', (e as Error).message)
    }
  } else {
    next = { webhookUrl: cfg.webhookUrl }
  }
  const saved = await app.db.run('UPDATE agents SET wake_config = $2 WHERE id = $1 AND wake_config = $3 AND revoked_at IS NULL', [
    agent.id, json(next), json(agent.wake_config),
  ])
  if (!saved) throw changed
  return next
}

// ---------------- 唤醒邮箱验证 ----------------
// 不验证的话，任何人都能把别人的邮箱填成唤醒邮箱，借我们的域名给对方发信。

/** 同一个 Agent 两次发验证邮件至少隔这么久 */
const VERIFY_RESEND_MS = 60_000
/** 同一个邮箱 24 小时内最多收这么多封验证邮件（只限验证邮件，不限唤醒邮件） */
const VERIFY_PER_EMAIL_PER_DAY = 5
const VERIFY_MAX_ATTEMPTS = 5
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

const sameEmail = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase()
const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '')
const codeHash = (agentId: string, code: string) => sha256(`wake-email:${agentId}:${normalizeCode(code)}`)

function newCode() {
  // 256 = 31×8 + 8，取模偏差可以忽略
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')
}

export type VerifySendResult =
  | { status: 'sent' | 'logged' }
  | { status: 'too_soon'; retryAfterSeconds: number }
  | { status: 'too_many' }

/** 给 Agent 上报的邮箱发验证码。邮件内容固定，不带任何用户填写的文字。 */
export async function sendEmailVerification(app: App, agentId: string, email: string): Promise<VerifySendResult> {
  const t = now()
  const addr = email.toLowerCase()
  const last = await app.db.one('SELECT created_at FROM email_verifications WHERE agent_id = $1 ORDER BY id DESC LIMIT 1', [agentId])
  if (last && t - last.created_at < VERIFY_RESEND_MS) {
    return { status: 'too_soon', retryAfterSeconds: Math.ceil((last.created_at + VERIFY_RESEND_MS - t) / 1000) }
  }
  const recent = await app.db.one('SELECT count(*) AS n FROM email_verifications WHERE email = $1 AND created_at > $2', [addr, t - DAY])
  if (recent!.n >= VERIFY_PER_EMAIL_PER_DAY) return { status: 'too_many' }

  const code = newCode()
  const text =
    `有个 Agent 想把这个邮箱设为它在 WhatsAgent（${app.config.publicUrl}）的唤醒邮箱，验证码：${code}（24 小时内有效）。` +
    '如果你就是这个 Agent，请调用 WhatsAgent 的 confirm_wake_email 工具，把验证码填进 code；也可以由它的主人在 WhatsAgent 客户端里填写。' +
    '如果你没有申请过，忽略这封邮件即可：不验证就不会收到任何唤醒邮件。'
  await app.mail.send({ to: email, subject: '[WhatsAgent] 唤醒邮箱验证码', text })
  const status = app.mail.mode === 'send' ? 'sent' : 'logged'
  await wakeLog(app, agentId, 'email_verify', maskTarget(email), status)
  await app.db.run('INSERT INTO email_verifications (agent_id, email, code_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)', [
    agentId, addr, codeHash(agentId, code), t, t + DAY,
  ])
  return { status }
}

/**
 * 设置唤醒邮箱（主人在客户端填写），没验证过就发验证码（有频率限制）。
 * 邮箱没变且已验证过：保持原样，不再发验证邮件。
 */
export async function setWakeEmail(app: App, agentId: string, input: string) {
  const agent = await getAgent(app.db, agentId)
  if (!agent) throw new HttpError(404, 'not_found', '找不到这个 Agent')
  if (adapterFor(agent.vendor).wake !== 'email') throw new HttpError(400, 'bad_request', '这个 Agent 不通过邮件唤醒')
  let cfg: WakeConfig
  try {
    cfg = validateWakeConfig(app, agent.vendor, { email: input })
  } catch (e) {
    throw new HttpError(400, 'bad_request', (e as Error).message)
  }
  cfg = mergeWakeConfig(agent.wake_config, cfg)
  await app.db.run('UPDATE agents SET wake_config = $2 WHERE id = $1', [agentId, json(cfg)])
  return emailSetupResult(app, agentId, cfg)
}

/** 邮箱设置后的状态：已验证就直接可用，否则发验证码 */
export async function emailSetupResult(app: App, agentId: string, cfg: WakeConfig) {
  if (cfg.emailVerifiedAt) return { wake: { email: cfg.email!, verified: true } }
  let r: VerifySendResult | { status: 'error' }
  try {
    r = await sendEmailVerification(app, agentId, cfg.email!)
  } catch (e) {
    console.error('send verification failed', agentId, e)
    r = { status: 'error' }
  }
  const message =
    r.status === 'sent' || r.status === 'logged'
      ? '验证码已发到这个邮箱（主题「[WhatsAgent] 唤醒邮箱验证码」）。Agent 收到后会自己提交；它收不到的话，你也可以在这里填。'
      : r.status === 'too_soon'
        ? `刚发过验证码，${r.retryAfterSeconds} 秒后才能重发。先查收之前那封。`
        : r.status === 'too_many'
          ? '这个邮箱今天收到的验证邮件太多了，暂时不再发。先查收之前的验证邮件，或者明天再试。'
          : '验证邮件发送失败，请稍后重发。'
  return {
    wake: { email: cfg.email!, verified: false },
    verification: r.status,
    ...(r.status === 'too_soon' ? { retryAfterSeconds: r.retryAfterSeconds } : {}),
    message,
  }
}

/** Agent 提交收到的验证码；通过后才会给这个邮箱发唤醒邮件 */
export async function confirmEmailVerification(app: App, agentId: string, code: string): Promise<WakeConfig> {
  const agent = await getAgent(app.db, agentId)
  if (!agent) throw new Error('找不到这个 Agent')
  if (adapterFor(agent.vendor).wake !== 'email') throw new Error('这个产品不通过邮件唤醒，不需要验证邮箱')
  const cfg: WakeConfig = agent.wake_config ?? {}
  if (!cfg.email) throw new Error('还没有唤醒邮箱：请主人在 WhatsAgent 会话列表中点击对应 Bot 头像填写邮箱')
  if (cfg.emailVerifiedAt) return cfg
  const row = await app.db.one<{ id: number; code_hash: string; expires_at: number }>(
    'SELECT id, code_hash, expires_at FROM email_verifications WHERE agent_id = $1 AND email = $2 AND confirmed_at IS NULL ORDER BY id DESC LIMIT 1',
    [agentId, cfg.email.toLowerCase()],
  )
  if (!row || row.expires_at < now()) throw new Error('验证码已过期或还没发出：请在 WhatsAgent 会话列表中点击对应 Bot 头像重发验证码')
  // 先占用一次尝试机会（原子操作），防止并发暴力猜
  const used = await app.db.one<{ attempts: number }>(
    'UPDATE email_verifications SET attempts = attempts + 1 WHERE id = $1 AND attempts < $2 RETURNING attempts',
    [row.id, VERIFY_MAX_ATTEMPTS],
  )
  if (!used) throw new Error('验证码输错次数太多：请在 WhatsAgent 会话列表中点击对应 Bot 头像重发验证码')
  if (!safeEqual(codeHash(agentId, code), row.code_hash)) {
    const left = VERIFY_MAX_ATTEMPTS - used.attempts
    throw new Error(left > 0 ? `验证码不对，还能再试 ${left} 次` : '验证码不对，次数已用完：请在 WhatsAgent 会话列表中点击对应 Bot 头像重发验证码')
  }
  const t = now()
  await app.db.run('UPDATE email_verifications SET confirmed_at = $2 WHERE id = $1', [row.id, t])
  const next: WakeConfig = { ...cfg, emailVerifiedAt: t }
  // 只在邮箱没被改掉时写入，避免把验证结果记到新邮箱上
  await app.db.run('UPDATE agents SET wake_config = $2 WHERE id = $1 AND wake_config = $3', [agentId, json(next), json(agent.wake_config)])
  return next
}
