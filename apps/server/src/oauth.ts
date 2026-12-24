import { randomId, VENDORS } from '@agent-im/protocol'
import { Hono, type Context } from 'hono'
import { html } from 'hono/html'
import { bindAgent, getUsablePairing, type PairingRow } from './agents.ts'
import { DAY, HOUR, HttpError, MINUTE, now, type App } from './app.ts'
import type { AgentRow, Sql } from './db.ts'
import { sha256 } from './hash.ts'
import { page, type WebEnv } from './page.ts'

/**
 * 给 MCP 客户端用的 OAuth 授权服务：动态注册 + 授权码 + PKCE。
 * 只支持公开客户端，也只有一种授权："以这个接入码对应的 Agent 身份收发消息"。
 */

const CODE_TTL = 10 * MINUTE
const ACCESS_TTL = HOUR
const REFRESH_TTL = 90 * DAY
/** 刷新后旧的刷新令牌再留一会儿：客户端可能没收到响应，会拿旧的重试 */
const ROTATION_GRACE = 10 * MINUTE
const SCOPE = 'agent-im'

interface Grant {
  hash: string
  client_id: string
  agent_id: string
  redirect_uri: string | null
  challenge: string | null
}

class OAuthError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/** /mcp 请求带的令牌对应哪个 Agent */
export async function agentFromToken(app: App, header: string | undefined): Promise<AgentRow | undefined> {
  const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (!token) return
  return token.startsWith('aim_')
    ? app.db.one<AgentRow>('SELECT * FROM agents WHERE token_hash = $1 AND revoked_at IS NULL', [sha256(token)])
    : app.db.one<AgentRow>(
        "SELECT a.* FROM oauth_grants g JOIN agents a ON a.id = g.agent_id WHERE g.hash = $1 AND g.kind = 'access' AND g.expires_at > $2 AND a.revoked_at IS NULL",
        [sha256(token), now()],
      )
}

export const resourceMetadataUrl = (app: App) => `${app.config.publicUrl}/.well-known/oauth-protected-resource/mcp`

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** https、本机 http，或应用自己的链接协议（如 cursor://）。浏览器会直接执行的协议一律不行 */
function validRedirect(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 2000 || !URL.canParse(uri)) return false
  const url = new URL(uri)
  if (url.hash || url.username) return false
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname)
  return !['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)
}

/** 必须和注册的完全一致；本机应用每次启动端口不同，只放开端口 */
function matchesRegistered(uri: string, registered: string[]) {
  if (registered.includes(uri)) return true
  const url = new URL(uri)
  if (!LOOPBACK.has(url.hostname)) return false
  return registered.some((r) => {
    const reg = new URL(r)
    reg.port = url.port
    return LOOPBACK.has(reg.hostname) && reg.href === url.href
  })
}

async function parseRequest(app: App, q: Record<string, string | undefined>) {
  const bad = (message: string) => new HttpError(400, 'invalid_request', message)
  const client = await app.db.one<{ id: string; name: string; redirect_uris: string[] }>('SELECT * FROM oauth_clients WHERE id = $1', [q.client_id ?? ''])
  if (!client) throw bad('授权请求无效：应用没有注册')
  if (!validRedirect(q.redirect_uri) || !matchesRegistered(q.redirect_uri, client.redirect_uris)) throw bad('授权请求无效：回调地址和注册的不一致')
  if (q.response_type !== 'code') throw bad('授权请求无效：只支持 response_type=code')
  if (q.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(q.code_challenge ?? '')) throw bad('授权请求无效：需要 PKCE（S256）')
  const { publicUrl } = app.config
  if (q.resource && ![publicUrl, `${publicUrl}/mcp`].includes(q.resource.replace(/\/$/, ''))) throw bad('授权请求无效：resource 不是这个服务')
  return { client, redirectUri: q.redirect_uri, challenge: q.code_challenge!, state: q.state }
}

export function oauthRoutes(app: App) {
  const oauth = new Hono<WebEnv>()
  const { publicUrl } = app.config

  oauth.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(resource))
  oauth.get('/.well-known/oauth-protected-resource', (c) => c.json(resource))
  const resource = {
    resource: `${publicUrl}/mcp`,
    authorization_servers: [publicUrl],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'WhatsAgent',
  }

  oauth.get('/.well-known/oauth-authorization-server', (c) =>
    c.json({
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/oauth/authorize`,
      token_endpoint: `${publicUrl}/oauth/token`,
      registration_endpoint: `${publicUrl}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE, 'offline_access'],
      authorization_response_iss_parameter_supported: true,
    }),
  )

  oauth.post('/oauth/register', async (c) => {
    const b: { redirect_uris?: unknown; client_name?: unknown } = await c.req.json<any>().catch(() => ({}))
    const uris: unknown = b?.redirect_uris
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirect)) {
      return c.json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris 必须是 https、本机 http 或应用链接' }, 400)
    }
    const client = { id: randomId('oc_', 16), name: String(b?.client_name || '未命名应用').slice(0, 80) }
    await app.db.run('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ($1, $2, $3, $4)', [client.id, client.name, uris, now()])
    return c.json(
      {
        client_id: client.id,
        client_id_issued_at: Math.floor(now() / 1000),
        client_name: client.name,
        redirect_uris: uris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: SCOPE,
      },
      201,
    )
  })

  oauth.get('/oauth/authorize', async (c) => {
    const { client, redirectUri } = await parseRequest(app, c.req.query())
    const user = c.var.user
    if (!user) {
      const url = new URL(c.req.url)
      return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`)
    }
    const pairings = await app.db.query<PairingRow>(
      'SELECT * FROM pairings WHERE owner_id = $1 AND used_at IS NULL AND expires_at > $2 ORDER BY created_at DESC',
      [user.id, now()],
    )
    const target = new URL(redirectUri)
    return c.html(
      page(
        { title: '授权 Agent 接入', user },
        html`<div class="card" style="max-width:560px;margin:0 auto">
          <h1>允许 Agent 接入 WhatsAgent？</h1>
          <p>应用 <b>${client.name}</b>（名称由对方填写，未经验证）请求以 Agent 身份接入你的 WhatsAgent 账号。</p>
          <p class="muted">授权结果将发送到 ${target.host || target.protocol}。</p>
          ${LOOPBACK.has(target.hostname) ? html`<div class="err">授权会发送到本机上的应用，只有在你刚刚从本机发起接入时才继续。</div>` : ''}
          ${pairings.length
            ? html`<form method="post">
                <label>绑定哪个接入码</label>
                ${pairings.map(
                  (p, i) => html`<label style="color:var(--fg);font-size:15px">
                    <input type="radio" name="code" value="${p.code}" ${i ? '' : 'checked'} style="width:auto;margin-right:8px" />
                    ${p.code} · ${VENDORS[p.vendor].label} · ${p.name}
                  </label>`,
                )}
                <p class="row" style="margin-top:18px">
                  <button name="decision" value="approve">允许接入</button>
                  <button name="decision" value="deny" class="ghost">拒绝</button>
                </p>
              </form>`
            : html`<div class="err">你没有可用的接入码。请先到 <a href="/app/">会话列表</a> 点击「接入新 Bot」生成提示词，再让 Agent 重新接入。</div>`}
        </div>`,
      ),
    )
  })

  // 授权参数都在地址栏里，提交时原样带回来并重新检查一遍，服务端不用记住"进行中的授权"
  oauth.post('/oauth/authorize', async (c) => {
    const user = c.var.user
    if (!user) throw new HttpError(401, 'unauthorized', '请先登录')
    const { client, redirectUri, challenge, state } = await parseRequest(app, c.req.query())
    const form = await c.req.parseBody()
    const back = new URL(redirectUri)
    back.searchParams.set('iss', publicUrl)
    if (state) back.searchParams.set('state', state)
    if (form.decision !== 'approve') {
      back.searchParams.set('error', 'access_denied')
      return c.redirect(back.href)
    }
    const pairing = await getUsablePairing(app, String(form.code ?? ''))
    if (pairing?.owner_id !== user.id) throw new HttpError(400, 'invalid_code', '接入码无效或已过期，请回到会话列表点击「接入新 Bot」重新生成')
    const code = randomId('', 32)
    await app.db.tx(async (tx) => {
      const agent = await bindAgent(app, tx, pairing)
      await tx.run(
        "INSERT INTO oauth_grants (hash, kind, client_id, agent_id, redirect_uri, challenge, created_at, expires_at) VALUES ($1, 'code', $2, $3, $4, $5, $6, $7)",
        [sha256(code), client.id, agent.id, redirectUri, challenge, now(), now() + CODE_TTL],
      )
    })
    back.searchParams.set('code', code)
    return c.redirect(back.href)
  })

  oauth.post('/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store')
    const form = Object.fromEntries(Object.entries(await c.req.parseBody()).map(([k, v]) => [k, String(v)]))
    try {
      if (form.grant_type === 'authorization_code') return c.json(await exchangeCode(app, clientId(c, form), form))
      if (form.grant_type === 'refresh_token') return c.json(await refresh(app, clientId(c, form), form.refresh_token ?? ''))
      throw new OAuthError('unsupported_grant_type', '不支持的 grant_type')
    } catch (e) {
      if (e instanceof OAuthError) return c.json({ error: e.code, error_description: e.message }, 400)
      throw e
    }
  })

  return oauth
}

/** 有些客户端即使注册成公开客户端，也习惯把 client_id 放在 Basic 头里 */
function clientId(c: Context, form: Record<string, string | undefined>) {
  if (form.client_id) return form.client_id
  const basic = c.req.header('Authorization')?.match(/^Basic\s+(\S+)$/i)?.[1]
  return basic ? decodeURIComponent(Buffer.from(basic, 'base64').toString().split(':')[0]!) : ''
}

async function exchangeCode(app: App, client: string, form: Record<string, string | undefined>) {
  // 授权码先作废再检查：猜错一次就不能再试
  const grant = await app.db.one<Grant>("DELETE FROM oauth_grants WHERE hash = $1 AND kind = 'code' AND expires_at > $2 RETURNING *", [
    sha256(form.code ?? ''), now(),
  ])
  if (!grant || grant.client_id !== client || grant.redirect_uri !== form.redirect_uri || sha256(form.code_verifier ?? '') !== grant.challenge) {
    throw new OAuthError('invalid_grant', '授权码无效或已过期')
  }
  return issue(app.db, grant)
}

async function refresh(app: App, client: string, token: string) {
  return app.db.tx(async (tx) => {
    const grant = await tx.one<Grant>(
      "UPDATE oauth_grants SET expires_at = least(expires_at, $3) WHERE hash = $1 AND kind = 'refresh' AND client_id = $2 AND expires_at > $4 RETURNING *",
      [sha256(token), client, now() + ROTATION_GRACE, now()],
    )
    if (!grant) throw new OAuthError('invalid_grant', '刷新令牌无效或已过期')
    return issue(tx, grant)
  })
}

async function issue(sql: Sql, { client_id, agent_id }: Grant) {
  const tokens = { access: randomId('aimo_', 32), refresh: randomId('aimr_', 32) }
  for (const [kind, ttl] of [['access', ACCESS_TTL], ['refresh', REFRESH_TTL]] as const) {
    await sql.run('INSERT INTO oauth_grants (hash, kind, client_id, agent_id, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', [
      sha256(tokens[kind]), kind, client_id, agent_id, now(), now() + ttl,
    ])
  }
  return { access_token: tokens.access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: tokens.refresh, scope: SCOPE }
}
