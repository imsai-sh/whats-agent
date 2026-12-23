import { randomId } from '@agent-im/protocol'
import { DAY, HttpError, now, type App } from './app.ts'
import type { Sql, UserRow } from './db.ts'
import { sha256 } from './hash.ts'

const SESSION_TTL = 30 * DAY

export const cleanName = (name: unknown) => (typeof name === 'string' ? name.trim().replace(/\s+/g, ' ').slice(0, 40) : '')

/** 邮箱、苹果账号和 Google 账号至少有一个，否则以后登录不回来。公开的用户名和它们无关。 */
export async function createUser(sql: Sql, displayName: unknown, login: { email?: string | null; appleId?: string; googleId?: string }): Promise<UserRow> {
  const username = 'im_' + randomId('', 8).replace(/-/g, '_').toLowerCase()
  const user = await sql.one<UserRow>(
    'INSERT INTO users (id, username, display_name, email, apple_id, google_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
    [randomId('u_', 12), username, cleanName(displayName) || username, login.email ?? null, login.appleId ?? null, login.googleId ?? null, now()],
  )
  return user!
}

export async function createSession(sql: Sql, userId: string) {
  const token = randomId('s_', 32)
  await sql.run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)', [
    sha256(token), userId, now(), now() + SESSION_TTL,
  ])
  return token
}

/** 一直在用的登录会自动续期，30 天没用过才需要重新登录 */
export async function userFromSession(app: App, token: string | undefined | null): Promise<UserRow | undefined> {
  if (!token) return
  const hash = sha256(token)
  const row = await app.db.one<{ user: UserRow; expires_at: number }>(
    'SELECT to_jsonb(u) AS user, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > $2',
    [hash, now()],
  )
  // 一天最多写一次库
  if (row && row.expires_at < now() + SESSION_TTL - DAY) await app.db.run('UPDATE sessions SET expires_at = $2 WHERE token_hash = $1', [hash, now() + SESSION_TTL])
  return row?.user
}

export async function deleteSession(app: App, token: string) {
  const hash = sha256(token)
  const session = await app.db.one<{ user_id: string }>('DELETE FROM sessions WHERE token_hash = $1 RETURNING user_id', [hash])
  if (session) app.live.closeSession(session.user_id, hash)
}

export async function renameUser(app: App, userId: string, displayName: unknown) {
  const name = cleanName(displayName)
  if (!name) throw new HttpError(400, 'invalid_name', '请填写昵称')
  return (await app.db.one<UserRow>('UPDATE users SET display_name = $2 WHERE id = $1 RETURNING *', [userId, name]))!
}

export const publicUser = (u: Pick<UserRow, 'id' | 'username' | 'display_name' | 'avatar'> & { email?: string | null }) => ({
  id: u.id,
  username: u.username,
  displayName: u.display_name,
  ...(u.avatar ? { avatar: u.avatar } : {}),
})
