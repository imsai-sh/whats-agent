import { randomId } from '@agent-im/protocol'
import { HttpError, MINUTE, now, type App } from './app.ts'
import { appleWeb } from './apple-login.ts'
import type { Tx, UserRow } from './db.ts'
import { google } from './google-login.ts'
import { sha256 } from './hash.ts'

/**
 * 去 Google、苹果的网站登录，网页、桌面版和 iPhone App 共用（iPhone 上的苹果登录直接用系统的，见 apple-login.ts）：
 *   1. 去 /login/<哪家>，这里记下是谁发起的，再跳到对方网站
 *   2. 对方让浏览器把身份令牌直接交到 /login/<哪家>/callback。服务器不用连过去换令牌：国内的服务器连不上 Google，苹果也不用另外管密钥
 *   3. 发回一个一次性登录码，发起的那一方带着自己的凭据来换登录状态
 * Google 不许在应用内的窗口里登录，桌面版第 2 步发生在系统浏览器里，登录码经本机端口交回去；iPhone App 用系统的登录窗口，经自己的链接交回去。
 * 因为要核对凭据，把自己的登录链接发给别人点，骗不到别人的账号。
 */

export interface Provider {
  name: string
  /** 在对方那里登记的客户端 ID。没配置就没有这个登录方式 */
  clientId(app: App): string | undefined
  authorizeUrl: string
  /** 除了通用参数之外要带的 */
  params: Record<string, string>
  /** 校验对方发来的内容。返回怎么找到或新建用户，以及登录之后要做的事 */
  identify(app: App, form: Record<string, string | undefined>, nonce: string): Promise<{
    locks: string[]
    user(tx: Tx): Promise<UserRow>
    after?(userId: string): Promise<void>
  }>
}

export const PROVIDERS = { google, apple: appleWeb }
export type ProviderId = keyof typeof PROVIDERS

/** 这个站点开启了哪几家 */
export const enabledProviders = (app: App) => (Object.keys(PROVIDERS) as ProviderId[]).filter((id) => PROVIDERS[id].clientId(app))

export const LOGIN_TTL = 10 * MINUTE

/** 登录结果交回哪里：桌面版的本机端口、iPhone App，都没有就是网页自己 */
export interface Origin {
  next: string
  port?: number | null | undefined
  app?: boolean
}

const expired = () => new HttpError(400, 'login_expired', '这次登录已失效，请重新登录')

/** browserHash 是发起方凭据的哈希。网页和桌面版的凭据在 Cookie 里，iPhone App 的在它自己手里 */
export async function startBrowserLogin(app: App, id: ProviderId, { browserHash, next, port, app: fromApp }: Origin & { browserHash: string }): Promise<string> {
  const { name, clientId, authorizeUrl, params } = PROVIDERS[id]
  const client = clientId(app)
  if (!client) throw new HttpError(404, 'not_configured', `这个站点没有开启 ${name} 登录，请换一种方式登录`)
  const state = randomId('', 32)
  await app.db.run('INSERT INTO browser_logins (state_hash, browser_hash, provider, next, port, app, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
    sha256(state), browserHash, id, next, port ?? null, !!fromApp, now() + LOGIN_TTL,
  ])
  const url = new URL(authorizeUrl)
  url.search = new URLSearchParams({
    client_id: client,
    redirect_uri: `${app.config.publicUrl}/login/${id}/callback`,
    response_mode: 'form_post',
    state,
    // 令牌里会原样带回来，别处拿到的令牌用不到这次登录上
    nonce: state,
    ...params,
  }).toString()
  return url.href
}

/** 这次登录是谁发起的、之后去哪 */
export async function findBrowserLogin(app: App, id: ProviderId, state: unknown) {
  const row = await app.db.one<{ next: string; port: number | null; app: boolean }>(
    'SELECT next, port, app FROM browser_logins WHERE state_hash = $1 AND provider = $2 AND code_hash IS NULL AND expires_at > $3',
    [sha256(String(state ?? '')), id, now()],
  )
  if (!row) throw expired()
  return row
}

/** 校验对方发来的身份令牌，返回一次性登录码 */
export async function acceptBrowserLogin(app: App, id: ProviderId, form: Record<string, string | undefined>): Promise<string> {
  const state = form.state ?? ''
  const who = await PROVIDERS[id].identify(app, form, state)
  const code = randomId('', 32)
  const userId = await app.db.tx(async (tx) => {
    for (const key of who.locks) await tx.run('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
    const user = await who.user(tx)
    const used = await tx.one(
      'UPDATE browser_logins SET user_id = $2, code_hash = $3 WHERE state_hash = $1 AND provider = $4 AND code_hash IS NULL AND expires_at > $5 RETURNING 1',
      [sha256(state), user.id, sha256(code), id, now()],
    )
    if (!used) throw expired()
    return user.id
  })
  await who.after?.(userId)
  return code
}

/** 用登录码换用户。只有发起登录的一方能换，也只能换一次 */
export async function finishBrowserLogin(app: App, code: unknown, browser: unknown) {
  const row = await app.db.one<{ user: UserRow; next: string }>(
    `WITH done AS (DELETE FROM browser_logins WHERE code_hash = $1 AND browser_hash = $2 AND expires_at > $3 RETURNING user_id, next)
     SELECT to_jsonb(u) AS user, done.next FROM done JOIN users u ON u.id = done.user_id`,
    [sha256(String(code ?? '')), sha256(String(browser ?? '')), now()],
  )
  if (!row) throw expired()
  return row
}
