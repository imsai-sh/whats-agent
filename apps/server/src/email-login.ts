import { randomInt } from 'node:crypto'
import { randomId, type EmailLogin, type LoginChallenge } from '@agent-im/protocol'
import { HOUR, HttpError, MINUTE, now, type App } from './app.ts'
import { createUser } from './accounts.ts'
import { enabledProviders, PROVIDERS } from './browser-login.ts'
import type { Tx, UserRow } from './db.ts'
import { safeEqual, sha256 } from './hash.ts'

const CODE_TTL = 10 * MINUTE
const MAX_ATTEMPTS = 5

function normalizeEmail(input: unknown) {
  const email = typeof input === 'string' ? input.trim().toLowerCase() : ''
  const [local, domain, extra] = email.split('@')
  if (
    email.length > 254 || !local || local.length > 64 || !domain || extra !== undefined ||
    !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local) ||
    !domain.includes('.') || !domain.split('.').every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))
  ) throw new HttpError(400, 'invalid_email', '请输入有效的邮箱地址')
  return email
}

/** 开启了 Google 或苹果登录的站点不用邮箱登录：邮箱随便就能注册，账号不可靠。只有应用商店审核用的演示账号例外 */
function checkAllowed(app: App, email: string) {
  const names = enabledProviders(app).map((id) => PROVIDERS[id].name)
  if (names.length && email !== app.config.review?.email) {
    throw new HttpError(403, 'email_login_closed', `邮箱验证码登录已停用，请通过 ${names.join(' 或 ')} 登录`)
  }
}

// challenge 只交给申请验证码的客户端。只凭数据库里的两个哈希无法枚举六位数字。
const codeHash = (challenge: string, code: string) => sha256(`login:${challenge}:${code}`)

/** binding：已经登录的人要绑定邮箱，不是登录 */
export async function requestLoginCode(app: App, input: unknown, ip: string, binding = false): Promise<LoginChallenge> {
  const email = normalizeEmail(input)
  if (!binding) checkAllowed(app, email)
  const emailHash = sha256(email)
  const challenge = randomId()
  const t = now()
  const id = await app.db.tx(async (tx) => {
    // 只按邮箱限流，不按 IP：活动现场很多人连着同一个网络，对我们来说是同一个 IP。
    // 要先数再写，同一个邮箱排队，避免并发请求同时通过检查
    await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [emailHash])
    const used = await tx.one('SELECT count(*) AS hour, count(*) FILTER (WHERE created_at > $2) AS minute FROM login_codes WHERE email_hash = $1 AND created_at > $3', [
      emailHash, t - MINUTE, t - HOUR,
    ])
    if (used!.minute || used!.hour >= 6) {
      throw new HttpError(429, 'too_many_codes', '验证码请求过于频繁，请稍后再试。两次发送至少间隔 60 秒。')
    }
    // IP 的哈希只留作排查恶意刷验证码
    const row = await tx.one(
      'INSERT INTO login_codes (email_hash, ip_hash, challenge_hash, created_at, expires_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [emailHash, sha256(ip), sha256(challenge), t, t + CODE_TTL],
    )
    return row!.id as number
  })

  const review = app.config.review?.email === email ? app.config.review : undefined
  const code = review?.code ?? String(randomInt(1_000_000)).padStart(6, '0')
  const text = `你的 WhatsAgent 登录验证码为 ${code}，10 分钟内有效。请勿将验证码透露给任何人或 Agent。如果不是你本人操作，请忽略此邮件。`
  try {
    if (!review) await app.mail.send({ to: email, subject: '[WhatsAgent] 登录验证码', text, html: `<p>${text}</p>` })
  } catch (e) {
    // 发信服务的异常可能包含收件地址或邮件内容，只记错误类型
    console.error('登录验证码发送失败', (e as { code?: string }).code ?? (e as Error).name)
    throw new HttpError(503, 'email_unavailable', '验证码发送失败，请稍后重试')
  }
  await app.db.run('UPDATE login_codes SET code_hash = $2 WHERE id = $1', [id, codeHash(challenge, code)])
  return { challenge, retryAfterSeconds: MINUTE / 1000 }
}

/** 核对验证码，对了就用掉它，在同一个事务里做后面的事 */
async function redeem<T>(app: App, input: EmailLogin, use: (tx: Tx, email: string) => Promise<T>): Promise<T> {
  const email = normalizeEmail(input?.email)
  const { challenge, code } = input
  const invalid = new HttpError(400, 'invalid_code', '验证码有误、已失效或已用完尝试次数，请检查最新邮件或重新获取')
  if (typeof challenge !== 'string' || !/^[\w-]{22}$/.test(challenge) || typeof code !== 'string' || !/^\d{6}$/.test(code)) throw invalid

  // 只认最后一次成功发出的验证码。先占用一次尝试机会并提交，猜错回滚不了，也就没法并发暴力猜。
  const row = await app.db.one<{ id: number; code_hash: string }>(
    `UPDATE login_codes SET attempts = attempts + 1
      WHERE id = (SELECT max(id) FROM login_codes WHERE email_hash = $1 AND code_hash IS NOT NULL)
        AND expires_at > $2 AND used_at IS NULL AND challenge_hash = $3 AND attempts < $4
      RETURNING id, code_hash`,
    [sha256(email), now(), sha256(challenge), MAX_ATTEMPTS],
  )
  if (!row || !safeEqual(row.code_hash, codeHash(challenge, code))) throw invalid

  return app.db.tx(async (tx) => {
    const t = now()
    // 消费验证码：并发提交同一个正确的验证码，只有一个能成功
    const used = await tx.one(
      `UPDATE login_codes SET used_at = $2 WHERE id = $1 AND used_at IS NULL
         AND id = (SELECT max(id) FROM login_codes WHERE email_hash = $3 AND code_hash IS NOT NULL) RETURNING id`,
      [row.id, t, sha256(email)],
    )
    if (!used) throw invalid
    return use(tx, email)
  })
}

/** 给用苹果账号登录、隐藏了邮箱的人绑定一个真实邮箱，之后电脑和网页上能用它登录同一个账号 */
export const bindEmail = (app: App, userId: string, input: EmailLogin) =>
  redeem(app, input, async (tx, email) => {
    await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`email:${email}`])
    if (await tx.one('SELECT 1 FROM users WHERE email = $1 AND id <> $2', [email, userId])) {
      throw new HttpError(409, 'email_taken', '这个邮箱已经有账号了。换一个邮箱，或者退出后用它登录。')
    }
    // 只能补上，不能改：否则拿到登录状态的人换个邮箱就能把账号据为己有
    const user = await tx.one<UserRow>('UPDATE users SET email = $2 WHERE id = $1 AND email IS NULL RETURNING *', [userId, email])
    if (!user) throw new HttpError(409, 'email_set', '这个账号已经绑定过邮箱了')
    return user
  })

export async function verifyEmailLogin(app: App, input: EmailLogin): Promise<UserRow> {
  // 绑定邮箱用的验证码不能拿来登录
  checkAllowed(app, normalizeEmail(input?.email))
  return redeem(app, input, async (tx, email): Promise<UserRow> => {
    await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`email:${email}`])
    const existing = await tx.one<UserRow>('SELECT * FROM users WHERE email = $1', [email])
    if (existing) return existing
    return createUser(tx, input.displayName, { email })
  })
}
