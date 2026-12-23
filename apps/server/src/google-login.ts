import { HttpError } from './app.ts'
import { createUser } from './accounts.ts'
import { saveGoogleAvatar } from './avatars.ts'
import type { Provider } from './browser-login.ts'
import type { UserRow } from './db.ts'
import { verifyIdToken } from './id-token.ts'

/** Google 账号登录，流程见 browser-login.ts */
export const google: Provider = {
  name: 'Google',
  clientId: (app) => app.config.googleClientId,
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  params: { response_type: 'id_token', scope: 'openid email profile', prompt: 'select_account' },

  async identify(app, { id_token: token }, nonce) {
    const { googleClientId, googleKeysUrl } = app.config
    const claims =
      googleClientId &&
      (await verifyIdToken({ id: 'google', name: ' Google ', issuer: 'https://accounts.google.com', audience: googleClientId, keysUrl: googleKeysUrl }, token))
    if (!claims || claims.nonce !== nonce) throw new HttpError(401, 'invalid_google_token', 'Google 登录没有通过验证，请再试一次')

    const { sub, hd } = claims
    const address = claims.email_verified === true && typeof claims.email === 'string' ? claims.email.toLowerCase() : null
    // 只有 Gmail 和企业邮箱由 Google 管理。用别家邮箱注册的 Google 账号，邮箱可能早就换了主人，不能凭它进别人的账号
    const email = address && (address.endsWith('@gmail.com') || typeof hd === 'string') ? address : null

    return {
      locks: [`google:${sub}`, ...(address ? [`email:${address}`] : [])],
      async user(tx) {
        const known = await tx.one<UserRow>('SELECT * FROM users WHERE google_id = $1', [sub])
        if (known) return known
        const owner = address && (await tx.one<UserRow>('SELECT * FROM users WHERE email = $1', [address]))
        if (owner && !email) {
          const { appleWebId, contactEmail } = app.config
          const ways = [appleWebId && '用同一个邮箱的 Apple 账号登录', contactEmail && `写信到 ${contactEmail} 找回`].filter(Boolean)
          throw new HttpError(409, 'email_taken', `${address} 已经有账号了，但 Google 不能确认这个邮箱现在归你。请${ways.join('，或') || '联系站点管理员'}`)
        }
        return owner && !owner.google_id
          ? (await tx.one<UserRow>('UPDATE users SET google_id = $2 WHERE id = $1 RETURNING *', [owner.id, sub]))!
          : createUser(tx, claims.name, { email: owner ? null : email, googleId: sub })
      },
      after: (userId) => saveGoogleAvatar(app, userId, claims.picture),
    }
  },
}
