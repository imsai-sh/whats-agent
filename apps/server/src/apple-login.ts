import { createHash } from 'node:crypto'
import { HttpError, type App } from './app.ts'
import { createUser } from './accounts.ts'
import type { Provider } from './browser-login.ts'
import type { Tx, UserRow } from './db.ts'
import { safeEqual } from './hash.ts'
import { verifyIdToken } from './id-token.ts'

/**
 * 苹果账号登录。iPhone App 用系统自带的，网页和桌面版去苹果的网站（流程见 browser-login.ts）。
 * 两边在苹果那里归在同一个 App 名下，拿到的用户标识一样，所以进的是同一个账号。
 */

/** 校验身份令牌。只认发给 audience 的，nonce 是令牌里应该写着的随机数 */
async function verifyIdentity(app: App, audience: string | undefined, token: unknown, nonce: string): Promise<{ sub: string; email: string | null }> {
  const claims =
    audience && (await verifyIdToken({ id: 'apple', name: '苹果', issuer: 'https://appleid.apple.com', audience, keysUrl: app.config.appleKeysUrl }, token))
  if (!claims || typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, nonce)) throw invalid()
  const { sub, email } = claims

  // 选了「隐藏邮件地址」拿到的是转发地址，不是他平时用来登录的邮箱，当作没有
  const verified = String(claims.email_verified) === 'true' && String(claims.is_private_email) !== 'true'
  return { sub, email: verified && typeof email === 'string' && !email.endsWith('@privaterelay.appleid.com') ? email.toLowerCase() : null }
}

const invalid = () => new HttpError(401, 'invalid_apple_token', '苹果登录没有通过验证，请再试一次')

const locks = ({ sub, email }: { sub: string; email: string | null }) => [`apple:${sub}`, ...(email ? [`email:${email}`] : [])]

async function findOrCreate(tx: Tx, { sub, email }: { sub: string; email: string | null }, displayName: unknown) {
  const known = await tx.one<UserRow>('SELECT * FROM users WHERE apple_id = $1', [sub])
  if (known) return known
  const owner = email && (await tx.one<UserRow>('SELECT * FROM users WHERE email = $1', [email]))
  // 苹果验证过这个邮箱，和验证码登录的是同一个人
  if (owner && !owner.apple_id) return (await tx.one<UserRow>('UPDATE users SET apple_id = $2 WHERE id = $1 RETURNING *', [owner.id, sub]))!
  return createUser(tx, displayName, { email: owner ? null : email, appleId: sub })
}

/** iPhone App 从系统拿到的令牌 */
export async function verifyAppleLogin(app: App, input: { identityToken?: unknown; nonce?: unknown; displayName?: unknown }): Promise<UserRow> {
  const { nonce } = input
  if (typeof nonce !== 'string' || nonce.length < 16) throw invalid()
  // 令牌里只有随机数的哈希，原文在发起登录的那台手机上：光偷到令牌用不了
  const who = await verifyIdentity(app, app.config.appleAppId, input.identityToken, createHash('sha256').update(nonce).digest('hex'))
  return app.db.tx(async (tx) => {
    for (const key of locks(who)) await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
    return findOrCreate(tx, who, input.displayName)
  })
}

export const appleWeb: Provider = {
  name: 'Apple',
  clientId: (app) => app.config.appleWebId,
  authorizeUrl: 'https://appleid.apple.com/auth/authorize',
  // 苹果不让只要 id_token。code 用不到，不换令牌就不用在服务器上放密钥
  params: { response_type: 'code id_token', scope: 'name email' },

  async identify(app, { id_token: token, user }, nonce) {
    const who = await verifyIdentity(app, app.config.appleWebId, token, nonce)
    return { locks: locks(who), user: (tx) => findOrCreate(tx, who, nameFrom(user)) }
  },
}

/** 苹果只在第一次登录时给名字，不在令牌里。只用作新账号的昵称，不用核实 */
function nameFrom(user: string | undefined) {
  try {
    const { firstName, lastName } = JSON.parse(user ?? '').name
    const parts = [firstName, lastName].filter((s): s is string => typeof s === 'string' && !!s.trim())
    // 中日韩的名字姓在前，中间没有空格
    return parts.every((s) => /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(s)) ? parts.reverse().join('') : parts.join(' ')
  } catch {
    return ''
  }
}
