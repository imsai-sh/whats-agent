import { randomId } from '@agent-im/protocol'
import { HttpError, type App } from './app.ts'
import type { UserRow } from './db.ts'
import { reach } from './mail.ts'

/**
 * Google 账号的头像。登录时取一份存下来，不让客户端直接去 Google 拿：
 * 国内打不开 Google 的图片，也免得 Google 知道谁在看谁的头像。
 */

const MAX_AVATAR = 512 * 1024

/** 只认这几种图片，按内容判断 */
function imageType(data: Buffer) {
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (data.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
}

async function download(photosUrl: string, picture: string) {
  const from = new URL(picture)
  if (from.protocol !== 'https:' || !/^lh\d+\.googleusercontent\.com$/.test(from.hostname)) throw new Error('不是 Google 的头像地址')
  const base = new URL(photosUrl)
  const key = decodeURIComponent(base.password)
  // 令牌里给的是 96 像素的，个人页要大一些
  const url = base.origin + base.pathname.replace(/\/$/, '') + from.pathname.replace(/=s\d+(-c)?$/, '=s256-c')
  const signal = AbortSignal.timeout(6000)
  const res = await reach(() => fetch(url, { signal, redirect: 'error', headers: key ? { Authorization: `Bearer ${key}` } : {} }))
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = Buffer.from(await res.arrayBuffer())
  const mime = imageType(data)
  if (!mime || data.length > MAX_AVATAR) throw new Error('不是图片，或图片太大')
  return { data, mime }
}

/** 用 Google 登录后更新头像。取不到就保留原来的，不影响登录 */
export async function saveGoogleAvatar(app: App, userId: string, picture: unknown) {
  if (typeof picture !== 'string' || !picture) return
  try {
    const { data, mime } = await download(app.config.googlePhotosUrl, picture)
    await app.db.tx(async (tx) => {
      const { avatar } = (await tx.one<UserRow>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]))!
      const old = await tx.one<{ same: boolean }>('SELECT data = $2 AS same FROM avatars WHERE user_id = $1', [userId, data])
      if (old?.same) return
      const id = randomId('', 16)
      await tx.run(
        `INSERT INTO avatars (user_id, id, mime, data) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id) DO UPDATE SET id = excluded.id, mime = excluded.mime, data = excluded.data`,
        [userId, id, mime, data],
      )
      // 第一次直接用上；本人关掉过就一直关着
      if (!old || avatar) await tx.run('UPDATE users SET avatar = $2 WHERE id = $1', [userId, id])
    })
  } catch (e) {
    console.error('取 Google 头像失败', (e as Error).message, (e as { code?: string }).code ?? '')
  }
}

export const hasGoogleAvatar = async (app: App, userId: string) => !!(await app.db.one('SELECT 1 FROM avatars WHERE user_id = $1', [userId]))

/** 用或不用 Google 头像 */
export async function useGoogleAvatar(app: App, userId: string, on: boolean) {
  const user = await app.db.one<UserRow>(
    on
      ? 'UPDATE users u SET avatar = a.id FROM avatars a WHERE u.id = $1 AND a.user_id = u.id RETURNING u.*'
      : 'UPDATE users SET avatar = NULL WHERE id = $1 RETURNING *',
    [userId],
  )
  if (!user) throw new HttpError(404, 'no_avatar', '还没有取到 Google 头像，请用 Google 账号重新登录一次')
  return user
}

/** 只给正在用的。本人关掉后，拿着旧地址也看不到 */
export const findAvatar = (app: App, id: string) =>
  app.db.one<{ data: Buffer; mime: string }>('SELECT a.data, a.mime FROM avatars a JOIN users u ON u.avatar = a.id WHERE a.id = $1', [id])
