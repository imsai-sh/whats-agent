import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer } from 'node:http'
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomId, type LoginChallenge } from '@agent-im/protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createSession } from '../src/accounts.ts'
import { clean } from '../src/housekeeping.ts'
import { sha256 } from '../src/hash.ts'
import { useServer } from './harness.ts'

const dir = mkdtempSync(join(tmpdir(), 'agent-im-web-'))
mkdirSync(join(dir, 'app/assets'), { recursive: true })
writeFileSync(join(dir, 'app/index.html'), '<script src="/app/assets/x-1.js"></script>')
copyFileSync(new URL('../../web/site.html', import.meta.url), join(dir, 'app/site.html'))
writeFileSync(join(dir, 'app/assets/x-1.js'), 'ok')
const apple = generateKeyPairSync('rsa', { modulusLength: 2048 })
const appleKeys = { keys: [{ ...apple.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] }
const keysUrl = `data:application/json,${encodeURIComponent(JSON.stringify(appleKeys))}`
const t = useServer({ webDir: dir, downloadsDir: dir, appleKeysUrl: keysUrl, contactEmail: 'privacy@example.com', review: { email: 'review@example.com', code: '246810' }, googleKeysUrl: `${keysUrl}#google`, googlePhotosUrl: 'http://:photo-key@127.0.0.1:9/photo' })

let nextIp = 0
function device() {
  const ip = `203.0.113.${++nextIp}`
  const post = (path: string, json: unknown) => t.call(path, { method: 'POST', json, ip })
  const form = (path: string, data: Record<string, string>, headers: Record<string, string> = {}) =>
    t.call(path, { method: 'POST', body: new URLSearchParams(data), ip, headers: { Origin: t.url, ...headers } })
  const send = (email: unknown) => post('/api/auth/email/request', { email })
  const verify = (data: unknown) => post('/api/auth/email/verify', data)
  async function request(email: string) {
    const r = await send(email)
    expect(r.status).toBe(200)
    const { challenge } = (await r.json()) as LoginChallenge
    return { email, challenge, code: t.codeFor(email.trim().toLowerCase()) }
  }
  const allowResend = (email: string) => t.app.db.run('UPDATE login_codes SET created_at = created_at - 61000 WHERE email_hash = $1', [sha256(email)])
  return { form, send, verify, request, allowResend }
}

describe('邮箱登录', () => {
  it('非法收件地址不发信', async () => {
    const d = device()
    for (const email of [null, ['a@example.com'], 'bad', 'a@b', 'a@b..com', 'a@b.com,attacker@example.org', 'a\r\nBcc:x@example.org']) {
      expect((await d.send(email)).status).toBe(400)
    }
    expect(t.sent).toHaveLength(0)
  })

  it('首次验证才建号，同一邮箱复用账号；公开信息里没有邮箱，验证码不明文保存', async () => {
    expect(await t.api('/auth/methods')).toEqual({ email: true })
    const d = device()
    const email = 'private+im@example.org'
    const login = await d.request('  Private+IM@EXAMPLE.org  ')
    const find = () => t.app.db.one('SELECT * FROM users WHERE email = $1', [email])
    const code = await t.app.db.one('SELECT * FROM login_codes WHERE email_hash = $1', [sha256(email)])
    expect(Object.values(code!)).not.toContain(login.code)
    expect(Object.values(code!)).not.toContain(login.challenge)
    expect((await d.verify({ ...login, email: 'other@example.org' })).status).toBe(400)
    expect((await d.verify({ ...login, challenge: 'a'.repeat(22) })).status).toBe(400)
    expect(await find()).toBeUndefined()

    const results = await Promise.all([d.verify(login), d.verify(login)])
    expect(results.map((r) => r.status).sort()).toEqual([200, 400])
    const { user, token } = (await results.find((r) => r.ok)!.json()) as any
    expect(user).toEqual({ id: expect.any(String), username: expect.any(String), displayName: user.username })
    expect(JSON.stringify(user)).not.toContain('private')

    await d.allowResend(email)
    const again = (await (await d.verify({ ...(await d.request(email)), displayName: '不会改昵称' })).json()) as any
    expect(again.user).toEqual(user)
    expect(again.token).not.toBe(token)

    const stranger = await t.human('Stranger')
    expect((await stranger.get(`/users/search?q=${user.username}`)).users).toEqual([user])
    expect((await stranger.get(`/users/search?q=${encodeURIComponent(email)}`)).users).toEqual([])
    expect((await stranger.get('/users/search?q=%25')).users).toEqual([])
  })

  it('超过五次尝试、重发和过期均导致旧码失效', async () => {
    const d = device()
    const email = 'limits@example.org'
    const login = await d.request(email)
    const wrong = login.code === '000000' ? '000001' : '000000'
    for (let i = 0; i < 5; i++) expect((await d.verify({ ...login, code: wrong })).status).toBe(400)
    expect((await d.verify(login)).status).toBe(400)
    await d.allowResend(email)
    const older = await d.request(email)
    await d.allowResend(email)
    const latest = await d.request(email)
    expect((await d.verify(older)).status).toBe(400)
    expect((await d.verify(latest)).status).toBe(200)
    expect((await d.verify(latest)).status).toBe(400)
    await d.allowResend(email)
    const expired = await d.request(email)
    await t.app.db.run('UPDATE login_codes SET expires_at = 1 WHERE email_hash = $1', [sha256(email)])
    expect((await d.verify(expired)).status).toBe(400)
  })

  it('官网和 API 共享邮箱限额，包括并发请求', async () => {
    const d = device()
    const email = 'rate@example.org'
    const before = t.sent.length
    expect((await Promise.all([d.send(email), d.send(email.toUpperCase())])).map((r) => r.status).sort()).toEqual([200, 429])
    expect((await d.form('/login/code', { email })).status).toBe(429)
    for (let i = 1; i < 6; i++) {
      await d.allowResend(email)
      await d.request(email)
    }
    await d.allowResend(email)
    expect((await device().send(email)).status).toBe(429)
    expect(t.sent.length - before).toBe(6)
  })

  it('同一个网络不限注册人数：活动现场的人都连着同一个 Wi-Fi', async () => {
    const d = device()
    const signUp = async (i: number) => (await d.verify(await d.request(`venue${i}@example.org`))).status
    for (let i = 0; i < 250; i += 25) {
      expect(await Promise.all(Array.from({ length: 25 }, (_, n) => signUp(i + n)))).toEqual(Array(25).fill(200))
    }
  })

  it('发信失败时不签发可用挑战，也不透露原因', async () => {
    const { deliver } = t
    t.deliver = async () => {
      throw new Error('private delivery details')
    }
    const r = await device().send('fail@example.org')
    t.deliver = deliver
    expect(r.status).toBe(503)
    expect(await r.text()).not.toContain('private')
    expect(await t.app.db.one('SELECT code_hash FROM login_codes WHERE email_hash = $1', [sha256('fail@example.org')])).toEqual({ code_hash: null })
  })
})

describe('网页会话', () => {
  const cookieOf = (r: Response) => r.headers.get('set-cookie')!.match(/sid=[^;]+/)![0]

  it('表单登录：保留回跳地址，只能跳到自己的页面，拒绝跨站提交', async () => {
    const d = device()
    const email = 'form@example.org'
    const next = '/oauth/authorize?state=a%2Bb&client_id=test'
    expect((await d.form('/login/code', { email }, { Origin: 'https://other.example' })).status).toBe(403)
    const html = await (await d.form('/login/code', { email, next })).text()
    expect(html).toContain('state=a%2Bb&amp;client_id=test')
    const challenge = html.match(/name="challenge" value="([^"]+)"/)![1]!
    const r = await d.form('/login', { email, next, challenge, code: t.codeFor(email) })
    expect([r.status, r.headers.get('location')]).toEqual([302, next])
    expect(r.headers.get('set-cookie')).toMatch(/HttpOnly/)
    for (const evil of ['//evil.example', 'https://evil.example', '/\\evil.example', '/\t/evil.example']) {
      expect(await (await t.call(`/login?next=${encodeURIComponent(evil)}`)).text()).not.toContain('evil')
    }
  })

  it('网页版需要登录，页面和静态资源的缓存、安全头正确', async () => {
    const { token } = await t.human('Browser')
    const headers = { Cookie: `sid=${token}` }
    const guest = await (await t.call('/')).text()
    expect(guest).toContain('给 Personal Agent')
    expect(guest).toContain('href="/login"')
    const home = await t.call('/', { headers })
    const member = await home.text()
    expect(home.status).toBe(200)
    expect(member).toContain('href="/app/">进入聊天<')
    expect(member).not.toContain('href="/login"')
    expect((await t.call('/app/')).headers.get('location')).toBe('/login?next=/app/')
    expect((await t.call('/dashboard', { headers })).headers.get('location')).toBe('/app/')
    const app = await t.call('/app/', { headers })
    expect(app.headers.get('cache-control')).toContain('no-store')
    expect(app.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(await app.text()).toContain('/app/assets/')
    const asset = await t.call('/app/assets/x-1.js')
    expect([await asset.text(), asset.headers.get('cache-control')]).toEqual(['ok', 'public, max-age=31536000, immutable'])
    for (const path of ['/app/assets/none.js', '/app/assets/..%2Findex.html', '/missing', '/dev/none']) expect((await t.call(path)).status).toBe(404)
  })

  it('Cookie 写操作和 WebSocket 校验来源，旧标签不能切换身份，退出后立即断开', async () => {
    const { token, id } = await t.human('Tabs')
    const Cookie = `sid=${token}`
    const status = async (path: string, headers: Record<string, string>, method = 'GET') => (await t.call(path, { method, headers })).status
    expect(await status('/api/me', { Cookie })).toBe(200)
    expect(await status('/api/me', { Cookie, 'X-Agent-User': 'other' })).toBe(401)
    expect(await status(`/api/me?token=${token}`, {})).toBe(401)
    expect(await status('/api/auth/logout', { Cookie, Origin: 'https://other.example' }, 'POST')).toBe(403)
    expect(await status('/api/auth/logout', { Cookie }, 'POST')).toBe(403)

    const socket = (headers: Record<string, string>) =>
      new Promise<number | WebSocket>((resolve) => {
        const ws = new WebSocket(`${t.url.replace('http', 'ws')}/api/ws?user=${id}`, { headers })
        ws.on('unexpected-response', (_q, r) => resolve(r.statusCode!))
        ws.on('open', () => resolve(ws))
        ws.on('error', () => {})
      })
    expect(await socket({ Cookie, Origin: 'https://other.example' })).toBe(403)
    expect(await socket({ Cookie })).toBe(403)
    const ws = (await socket({ Cookie, Origin: t.url })) as WebSocket
    const closed = new Promise((resolve) => ws.on('close', resolve))
    const out = await t.call('/api/auth/logout', { method: 'POST', headers: { Cookie, Origin: t.url, 'X-Agent-User': id } })
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0')
    await closed
    expect(await status('/api/me', { Cookie })).toBe(401)
  })

  it('邀请链接：登录后直接进群，能看到之前的消息；没登录和失效的链接进不去', async () => {
    const alice = await t.human('Alice')
    const group = await alice.group('路演现场')
    await alice.send(group, '欢迎')
    const { code, url } = await alice.post('/invites', { conversationId: group })
    expect(url).toBe(`${t.url}/i/${code}`)
    expect((await alice.post('/invites', { conversationId: group })).code).toBe(code)
    const d = device()
    const next = `/i/${code}`
    const html = await (await t.call(next)).text()
    expect(html).toContain('路演现场')
    expect(html).toContain(`/login?next=${encodeURIComponent(next)}`)
    expect(html).not.toContain('name="name"')

    // 只填昵称进不来，也不会留下账号
    const count = () => t.app.db.one('SELECT count(*) AS n FROM users')
    const users = await count()
    const anonymous = await d.form(next, { name: '路人' })
    expect(anonymous.headers.get('location')).toBe(`/login?next=${encodeURIComponent(next)}`)
    expect(anonymous.headers.get('set-cookie')).toBeNull()
    expect(await count()).toEqual(users)

    const login = await d.request('judge@example.com')
    const joined = await d.form('/login', { ...login, next, displayName: '<b>评委</b>' })
    expect(joined.headers.get('location')).toBe(`/app/#${group}`)
    const Cookie = cookieOf(joined)
    const me = (await (await t.call('/api/me', { headers: { Cookie } })).json()) as any
    expect(me).toMatchObject({ email: 'judge@example.com', user: { displayName: '<b>评委</b>' } })
    const { messages } = (await (await t.call(`/api/conversations/${group}/messages`, { headers: { Cookie } })).json()) as any
    expect(messages.map((m: any) => m.body?.text ?? m.system?.type)).toContain('欢迎')
    // 再点一次还是同一个人
    await d.form(next, {}, { Cookie })
    expect((await alice.conversations())[0]!.members).toHaveLength(2)
    expect(await (await t.call(next, { headers: { Cookie } })).text()).toContain('&lt;b&gt;评委&lt;/b&gt;')

    const personal = await alice.post('/invites')
    const chat = await d.form(`/i/${personal.code}`, {}, { Cookie })
    expect(chat.headers.get('location')).toMatch(/^\/app\/#c_/)
    await expect(alice.post(`/invites/${personal.code}/accept`)).rejects.toThrow(/own_invite/)

    // 登录途中链接失效：照样登录，回到链接页看原因
    const late = await d.request('late@example.com')
    await t.app.db.run('UPDATE invites SET expires_at = 1 WHERE code = $1', [code])
    const missed = await d.form('/login', { ...late, next })
    expect(missed.headers.get('location')).toBe(next)
    expect(cookieOf(missed)).toMatch(/^sid=/)
    expect((await t.call(next)).status).toBe(404)
    expect((await alice.conversations()).find((c) => c.id === group)!.members).toHaveLength(2)
  })

  it('按清单提供安装包，支持断点续传，清单外的文件拿不到', async () => {
    const mac = async () => (await t.call('/download/mac')).headers.get('location')
    expect(await mac()).toBe('/')
    writeFileSync(join(dir, 'AgentIM.dmg'), '0123456789')
    writeFileSync(join(dir, 'secret.bin'), 'x')
    writeFileSync(join(dir, 'latest.json'), JSON.stringify({ version: '1.0.0', releasedAt: '2026-12-10T00:00:00Z', files: [{ platform: 'mac-arm64', name: 'AgentIM.dmg', size: 10, sha256: 'abc' }] }))
    expect(await mac()).toBe('/download/AgentIM.dmg')
    // 也发到了 GitHub：优先从那里下载，备用的还是这台服务器
    const url = 'https://github.com/someone/app/releases/download/v1.0.0/AgentIM.dmg'
    writeFileSync(join(dir, 'latest.json'), JSON.stringify({ version: '1.0.0', releasedAt: '2026-12-10T00:00:00Z', files: [{ platform: 'mac-arm64', name: 'AgentIM.dmg', size: 10, sha256: 'abc', url }] }))
    expect(await mac()).toBe(url)
    expect((await t.call('/download/mac?backup')).headers.get('location')).toBe('/download/AgentIM.dmg')
    // 旧版客户端还会打开以前的下载页
    expect((await t.call('/download')).headers.get('location')).toBe('/')
    const full = await t.call('/download/AgentIM.dmg')
    expect(full.headers.get('content-disposition')).toContain('attachment')
    expect(await full.text()).toBe('0123456789')
    const part = await t.call('/download/AgentIM.dmg', { headers: { Range: 'bytes=2-4' } })
    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 2-4/10', '234'])
    for (const name of ['secret.bin', '..%2Flatest.json', 'app']) expect((await t.call(`/download/${name}`)).status).toBe(404)
  })

  it('告诉桌面版和 iPhone App 有没有新版本', async () => {
    const file = { platform: 'mac-arm64', size: 3, sha256: 'abc' }
    const release = { version: '1.1.0', releasedAt: '2026-12-10T00:00:00Z', files: [{ ...file, name: 'App.dmg' }] }
    writeFileSync(join(dir, 'App.zip'), 'zip')
    // 以前发布的清单里没有自动更新用的包
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(release))
    expect((await t.call('/download/update/mac-arm64')).status).toBe(204)
    expect((await t.call('/download/App.zip')).status).toBe(404)

    writeFileSync(join(dir, 'latest.json'), JSON.stringify({ ...release, updates: [{ ...file, name: 'App.zip' }] }))
    const feed = await (await t.call('/download/update/mac-arm64')).json()
    expect(feed).toMatchObject({ name: '1.1.0', url: expect.stringMatching(/^http.*\/download\/App\.zip$/) })
    expect(await (await t.call('/download/App.zip')).text()).toBe('zip')
    expect((await t.call('/download/update/mac-x64')).status).toBe(204)
    expect((await t.call('/download/mac')).headers.get('location')).toBe('/download/App.dmg')

    expect((await t.call('/download/ios.json')).status).toBe(404)
    const ios = { version: '0.2.0', build: 7, minBuild: 5, url: 'https://example.com/app' }
    writeFileSync(join(dir, 'ios.json'), JSON.stringify(ios))
    expect(await (await t.call('/download/ios.json')).json()).toEqual(ios)
  })

  it('有能扫的群二维码才显示用户反馈群，过期就收起来', async () => {
    const see = async (path: string) => (await t.call(path)).text()
    const hidden = async () => {
      expect((await t.call('/download/group.json')).status).toBe(404)
      expect((await t.call('/download/group.png')).status).toBe(404)
      for (const path of ['/', '/support']) expect(await see(path)).not.toContain('group.png')
    }
    await hidden()

    writeFileSync(join(dir, 'group.png'), 'png')
    writeFileSync(join(dir, 'group.json'), JSON.stringify({ expires: '2099-12-31' }))
    expect(await (await t.call('/download/group.json')).json()).toEqual({ expires: '2099-12-31' })
    expect(await see('/download/group.png')).toBe('png')
    for (const path of ['/', '/support']) {
      expect(await see(path)).toContain('/download/group.png?2099-12-31')
      expect(await see(path)).toContain('12 月 31 日前有效')
    }

    writeFileSync(join(dir, 'group.json'), JSON.stringify({ expires: '2020-01-01' }))
    await hidden()
  })

  it('公布了 iPhone 版，官网才推荐安装', async () => {
    const url = 'https://testflight.apple.com/join/abc'
    const see = async (device: string) => (await t.call('/', { headers: { 'User-Agent': device } })).text()
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
    rmSync(join(dir, 'ios.json'), { force: true })
    expect(await see(iphone)).not.toContain('iPhone</a>')

    writeFileSync(join(dir, 'ios.json'), JSON.stringify({ version: '1.0.1', build: 8, url }))
    for (const device of [iphone, mac]) expect(await see(device)).toContain(`href="${url}"`)
    // 都列出来，只强调一个：iPhone 上是 App，别处是 Mac
    const buttons = (page: string) => [...page.matchAll(/class="(btn[^"]*)" [^>]+><svg.{0,80}<\/svg>(Mac|Linux|iPhone)<\/a>/g)].map((m) => `${m[2]} ${m[1]}`)
    const twice = (list: string[]) => [...list, ...list]
    expect(buttons(await see(iphone))).toEqual(twice(['iPhone btn', 'Mac btn ghost', 'Linux btn ghost']))
    expect(buttons(await see(mac))).toEqual(twice(['Mac btn', 'iPhone btn ghost', 'Linux btn ghost']))
  })
})

describe('OAuth', () => {
  const verifier = randomId('', 32)
  const redirect = 'http://127.0.0.1:5000/callback'

  async function setup() {
    const owner = await t.human('Owner')
    const { code } = await owner.post('/pairings', { vendor: 'custom', name: 'OAuth Bot' })
    const reg = await t.call('/oauth/register', { method: 'POST', json: { client_name: 'Test App', redirect_uris: [redirect], token_endpoint_auth_method: 'client_secret_post' } })
    const client = (await reg.json()) as any
    expect(client).toMatchObject({ token_endpoint_auth_method: 'none' })
    const params = {
      client_id: client.client_id as string, redirect_uri: redirect, response_type: 'code', state: 's&1', code_challenge: sha256(verifier),
      code_challenge_method: 'S256', resource: `${t.url}/mcp`,
    }
    const headers = { Cookie: `sid=${owner.token}`, Origin: t.url }
    const authorize = (over: Record<string, string> = {}, init: object = {}) => t.call(`/oauth/authorize?${new URLSearchParams({ ...params, ...over })}`, { headers, ...init })
    const approve = (form: Record<string, string>, over = {}) => authorize(over, { method: 'POST', body: new URLSearchParams(form) })
    const token = async (form: Record<string, string>) => {
      const r = await t.call('/oauth/token', { method: 'POST', body: new URLSearchParams(form) })
      return { status: r.status, ...((await r.json()) as any) }
    }
    return { owner, code, params, authorize, approve, token }
  }

  it('走完授权：登录、选接入码、换令牌、刷新；授权码和接入码都只能用一次', async () => {
    const { owner, code, params, authorize, approve, token } = await setup()
    const anonymous = await authorize({}, { headers: {} })
    expect(decodeURIComponent(anonymous.headers.get('location')!)).toContain('/login?next=/oauth/authorize?client_id=')
    const page = await (await authorize()).text()
    expect(page).toContain(code)
    expect(page).toContain('Test App')
    // 本机应用每次启动端口不同
    const redirect_uri = redirect.replace('5000', '61234')
    const back = new URL((await approve({ decision: 'approve', code }, { redirect_uri })).headers.get('location')!)
    expect(back.port).toBe('61234')
    expect(Object.fromEntries(back.searchParams)).toMatchObject({ state: 's&1', iss: t.url })
    const exchange = { grant_type: 'authorization_code', client_id: params.client_id, redirect_uri, code: back.searchParams.get('code')!, code_verifier: verifier }
    const got = await token(exchange)
    expect(got).toMatchObject({ status: 200, token_type: 'Bearer', expires_in: 3600 })
    expect(await token(exchange)).toMatchObject({ status: 400, error: 'invalid_grant' })
    expect((await approve({ decision: 'approve', code })).status).toBe(400)

    const list = (access: string) => t.call('/mcp', { method: 'POST', token: access, json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
    expect((await list(got.access_token)).status).toBe(200)
    expect((await list(got.refresh_token)).status).toBe(401)
    const refresh = (refresh_token: string) => token({ grant_type: 'refresh_token', client_id: params.client_id, refresh_token })
    const next = await refresh(got.refresh_token)
    expect((await list(next.access_token)).status).toBe(200)
    // 没收到响应的客户端会用旧令牌重试
    expect((await refresh(got.refresh_token)).status).toBe(200)
    await t.app.db.run('UPDATE oauth_grants SET expires_at = expires_at - 700000 WHERE hash = $1', [sha256(got.refresh_token)])
    expect((await refresh(got.refresh_token)).error).toBe('invalid_grant')
    const stored = JSON.stringify(await t.app.db.query('SELECT * FROM oauth_grants'))
    for (const secret of [next.access_token, next.refresh_token]) expect(stored).not.toContain(secret)

    const [agent] = (await owner.get('/agents')).agents
    await owner.delete(`/agents/${agent.id}`)
    expect((await list(next.access_token)).status).toBe(401)
    expect((await refresh(next.refresh_token)).error).toBe('invalid_grant')
  })

  it('拒绝不安全的参数：回调地址、PKCE、别人的接入码、跨站提交', async () => {
    const { code, params, authorize, approve, token } = await setup()
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'http://example.com/cb', 'https://a.example/#x', 'nope']) {
      expect((await t.call('/oauth/register', { method: 'POST', json: { redirect_uris: [bad] } })).status).toBe(400)
    }
    expect((await t.call('/oauth/register', { method: 'POST', json: { redirect_uris: ['cursor://auth/cb', 'https://a.example/cb'] } })).status).toBe(201)
    const wrong: Record<string, string>[] = [{ redirect_uri: 'https://evil.example/cb' }, { redirect_uri: `${redirect}/other` }, { code_challenge_method: 'plain' }, { code_challenge: '' }, { client_id: 'x' }, { resource: 'https://other.example/mcp' }]
    for (const over of wrong) {
      expect((await authorize(over)).status).toBe(400)
      expect((await approve({ decision: 'approve', code }, over)).status).toBe(400)
    }
    const other = await setup()
    expect((await approve({ decision: 'approve', code: other.code })).status).toBe(400)
    expect((await authorize({}, { method: 'POST', body: new URLSearchParams({ decision: 'approve', code }), headers: { Origin: 'https://evil.example' } })).status).toBe(403)
    expect((await approve({ decision: 'deny' })).headers.get('location')).toContain('error=access_denied')

    const back = new URL((await approve({ decision: 'approve', code })).headers.get('location')!)
    const exchange = { grant_type: 'authorization_code', client_id: params.client_id, redirect_uri: redirect, code: back.searchParams.get('code')!, code_verifier: 'wrong' }
    expect((await token(exchange)).error).toBe('invalid_grant')
    // 猜错一次就作废
    expect((await token({ ...exchange, code_verifier: verifier })).error).toBe('invalid_grant')
  })

  it('没授权时告诉客户端去哪里授权，浏览器里的客户端也读得到', async () => {
    const r = await t.call('/mcp', { method: 'POST', json: {}, headers: { Origin: 'https://client.example' } })
    expect(r.status).toBe(401)
    expect(r.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate')
    const meta = r.headers.get('www-authenticate')!.match(/resource_metadata="([^"]+)"/)![1]!
    const { resource, authorization_servers } = (await (await fetch(meta)).json()) as any
    expect([resource, authorization_servers]).toEqual([`${t.url}/mcp`, [t.url]])
  })
})

it('一直在用的登录自动续期，过期的不能复活', async () => {
  const alice = await t.human('Renew')
  const expiry = async () => (await t.app.db.one('SELECT expires_at FROM sessions WHERE token_hash = $1', [sha256(alice.token)]))!.expires_at as number
  const set = (at: number) => t.app.db.run('UPDATE sessions SET expires_at = $2 WHERE token_hash = $1', [sha256(alice.token), at])
  const day = 24 * 3600_000
  await set(Date.now() + 2 * day)
  await alice.get('/me')
  expect(await expiry()).toBeGreaterThan(Date.now() + 29 * day)
  await set(Date.now() - 1)
  await expect(alice.get('/me')).rejects.toThrow('401')
  expect(await expiry()).toBeLessThan(Date.now())
})

it('定时清理只删过期的', async () => {
  const alice = await t.human('Clean')
  const [stale, fresh, hook] = [await alice.bot('muse'), await alice.bot('muse'), await alice.bot('grok')]
  await t.app.db.run('UPDATE agents SET created_at = $2 WHERE id = ANY($1)', [[stale.id, hook.id], Date.now() - 25 * 3600_000])
  await clean(t.app)
  expect((await stale.rpc('tools/list')).status).toBe(401)
  expect(await fresh.tool('whoami')).toMatchObject({ setup_complete: false })
  expect(await hook.tool('whoami')).toMatchObject({ setup_complete: true })
  expect((await alice.get('/me')).user.id).toBe(alice.id)
})

describe('苹果账号登录', () => {
  const NONCE = 'n'.repeat(32)
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  function identity(claims: Record<string, unknown> = {}, { alg = 'RS256', kid = 'k1', key = apple.privateKey } = {}) {
    const body = `${part({ alg, kid })}.${part({
      iss: 'https://appleid.apple.com', aud: 'com.wsw.whatsagent', exp: Math.floor(Date.now() / 1000) + 600, sub: 'apple-1',
      nonce: createHash('sha256').update(NONCE).digest('hex'), ...claims,
    })}`
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`
  }
  const login = (identityToken: unknown, extra: object = {}) => t.call('/api/auth/apple', { method: 'POST', json: { identityToken, nonce: NONCE, ...extra } })
  const ok = async (token: string, extra?: object) => {
    const r = await login(token, extra)
    expect(r.status).toBe(200)
    return (await r.json()) as { token: string; user: { id: string; displayName: string } }
  }
  const hidden = { email: 'x1@privaterelay.appleid.com', email_verified: 'true', is_private_email: 'true' }

  it('伪造、过期、发给别的 App、随机数对不上的令牌都不认', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    const good = identity()
    const [head, , signature] = good.split('.')
    const bad = [
      null, '', 'a.b.c', `${good}.x`, `${head}.${part({ sub: 'apple-1' })}.${signature}`,
      identity({}, { key: other }), identity({}, { alg: 'none' }), identity({}, { alg: 'HS256' }), identity({}, { kid: 'unknown' }),
      identity({ iss: 'https://evil.example' }), identity({ aud: 'com.example.other' }), identity({ aud: ['com.wsw.whatsagent', 'x'] }),
      identity({ exp: 1 }), identity({ exp: undefined }), identity({ sub: '' }), identity({ nonce: undefined }), identity({ nonce: NONCE }),
    ]
    for (const token of bad) expect((await login(token)).status, String(token)).toBe(401)
    expect((await login(good, { nonce: 'm'.repeat(32) })).status).toBe(401)
    expect((await login(good, { nonce: undefined })).status).toBe(401)
  })

  it('首次登录建号，之后认苹果标识；并发也只建一个', async () => {
    const claims = { sub: 'apple-new', email: 'New@Example.com', email_verified: true }
    const both = await Promise.all([ok(identity(claims), { displayName: '小满' }), ok(identity(claims), { displayName: '小满' })])
    expect(both[0].user.id).toBe(both[1].user.id)
    expect(both[0].user.displayName).toBe('小满')
    // 之后换了邮箱或不再给邮箱，还是同一个人
    expect((await ok(identity({ sub: 'apple-new' }))).user.id).toBe(both[0].user.id)
    expect(await t.api('/me', { token: both[0].token })).toMatchObject({ email: 'new@example.com' })
  })

  it('和验证码登录是同一个邮箱，就进同一个账号；没验证过的邮箱不算', async () => {
    const u = await t.human('same')
    expect((await ok(identity({ sub: 'apple-x', email: u.email }))).user.id).not.toBe(u.id)
    expect((await ok(identity({ sub: 'apple-same', email: u.email, email_verified: 'true' }))).user.id).toBe(u.id)
    // 已经连着一个苹果账号，不会被另一个顶掉
    expect((await ok(identity({ sub: 'apple-y', email: u.email, email_verified: 'true' }))).user.id).not.toBe(u.id)
  })

  it('隐藏了邮箱：可以绑定一个真实的，之后两种方式都进同一个账号，绑定后不能再改', async () => {
    const d = device()
    const me = await ok(identity({ sub: 'apple-hidden', ...hidden }))
    const bind = (json: unknown) => t.call('/api/me/email', { method: 'POST', token: me.token, json })
    expect(await t.api('/me', { token: me.token })).toMatchObject({ email: null, apple: true })

    const taken = await t.human('taken')
    await d.allowResend(taken.email)
    expect((await bind(await d.request(taken.email))).status).toBe(409)

    const code = await d.request('real@example.com')
    expect((await bind({ ...code, code: code.code === '000000' ? '111111' : '000000' })).status).toBe(400)
    expect(await (await bind(code)).json()).toEqual({ email: 'real@example.com' })
    await d.allowResend('real@example.com')
    expect(((await (await d.verify(await d.request('real@example.com'))).json()) as any).user.id).toBe(me.user.id)
    expect((await bind(await d.request('second@example.com'))).status).toBe(409)
    expect(await t.api('/me', { token: me.token })).toMatchObject({ email: 'real@example.com' })
  })
})

describe('去别家网站登录', () => {
  beforeAll(() => void Object.assign(t.app.config, { googleClientId: 'google-client', appleWebId: 'apple-web' }))

  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  function identity(claims: Record<string, unknown>, key = apple.privateKey) {
    const body = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ iss: 'https://accounts.google.com', aud: 'google-client', exp: Math.floor(Date.now() / 1000) + 600, ...claims })}`
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`
  }
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(';')[0]
  const open = (path: string, cookie = '', ua = 'Mozilla/5.0') => t.call(path, { headers: { Cookie: cookie, 'User-Agent': ua } })
  /** 对方让浏览器提交过来，不带我们的 Cookie */
  const callback = (data: Record<string, string>, provider = 'google') =>
    t.call(`/login/${provider}/callback`, { method: 'POST', body: new URLSearchParams(data), headers: { Origin: 'https://accounts.google.com' } })

  async function begin(query = '', provider = 'google') {
    const r = await open(`/login/${provider}${query}`)
    const url = new URL(r.status === 302 ? r.headers.get('Location')! : (await r.text()).match(/href="(https:\/\/(?:accounts|appleid)[^"]+)"/)![1]!.replaceAll('&amp;', '&'))
    return { url, state: url.searchParams.get('state')!, cookie: cookieOf(r, 'login')! }
  }
  const me = async (r: Response) => {
    const sid = cookieOf(r, 'sid')
    expect(sid, await r.clone().text()).toBeTruthy()
    return (await (await open('/api/me', sid)).json()) as { user: { id: string; displayName: string; avatar?: string }; email: string | null; google: boolean; phoneOnly: boolean }
  }
  async function login(claims: Record<string, unknown>) {
    const { state, cookie } = await begin()
    const back = await callback({ state, id_token: identity({ nonce: state, ...claims }) })
    expect(back.status, await back.clone().text()).toBe(303)
    return me(await open(back.headers.get('Location')!, cookie))
  }
  const gmail = (name: string) => ({ email: `${name}@gmail.com`, email_verified: true })

  it('网页登录：跳去 Google，回来直接进要去的页面', async () => {
    expect(await (await open('/login?next=/download')).text()).toContain('href="/login/google?next=%2Fdownload"')
    const { url, state, cookie } = await begin('?next=/download')
    expect(url.origin).toBe('https://accounts.google.com')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'google-client', redirect_uri: `${t.url}/login/google/callback`, response_type: 'id_token', response_mode: 'form_post', nonce: state,
    })
    const back = await callback({ state, id_token: identity({ nonce: state, sub: 'g-web', name: '小满', ...gmail('web') }) })
    expect(back.headers.get('Location')).toMatch(/^\/login\/google\/finish\?code=[\w-]{43}$/)
    expect(cookieOf(back, 'sid')).toBeUndefined()
    const done = await open(back.headers.get('Location')!, cookie)
    expect(done.headers.get('Location')).toBe('/download')
    expect(await me(done)).toMatchObject({ user: { displayName: '小满' }, email: 'web@gmail.com', google: true })
    // 登录码和 state 都只能用一次
    expect((await open(back.headers.get('Location')!, cookie)).status).toBe(400)
    expect((await callback({ state, id_token: identity({ nonce: state, sub: 'g-web' }) })).status).toBe(400)
  })

  it('桌面版：登录码交到本机端口，只有发起登录的窗口能用', async () => {
    const { state, cookie } = await begin('?port=54321')
    // 取消后还能接着登录
    expect((await callback({ state, error: 'access_denied' })).headers.get('Location')).toBe('http://127.0.0.1:54321/login')
    const back = await callback({ state, id_token: identity({ nonce: state, sub: 'g-desktop', ...gmail('desktop') }) })
    const to = new URL(back.headers.get('Location')!)
    expect(to.origin + to.pathname).toBe('http://127.0.0.1:54321/login')
    const finish = `/login/google/finish?code=${to.searchParams.get('code')}`
    // 把自己的登录链接发给别人点，骗不到别人的账号；反过来也不能让别人登进我的账号
    expect((await open(finish)).status).toBe(400)
    expect((await open(finish, (await begin()).cookie)).status).toBe(400)
    expect((await me(await open(finish, cookie))).email).toBe('desktop@gmail.com')
    for (const port of ['80', '70000', '1.5e4.1', '3000.5']) expect((await open(`/login/google?port=${port}`)).headers.get('Location') ?? '').not.toContain(port)
  })

  it('iPhone App：登录码交回 App，只有留着凭据的那台手机能用', async () => {
    const verifier = 'v'.repeat(43)
    const { state } = await begin(`?app=${sha256(verifier)}`)
    // 点了取消
    expect((await callback({ state, error: 'access_denied' })).headers.get('Location')).toBe('agentim-login://done?')
    const back = await callback({ state, id_token: identity({ nonce: state, sub: 'g-phone', ...gmail('phone') }) })
    const to = new URL(back.headers.get('Location')!)
    expect(to.href).toMatch(/^agentim-login:\/\/done\?code=[\w-]{43}$/)
    const code = to.searchParams.get('code')
    const redeem = (json: unknown) => t.call('/api/auth/browser', { method: 'POST', json })
    for (const bad of [{ code }, { code, verifier: 'x' }, { code, verifier: sha256(verifier) }, { code: 'x', verifier }, {}]) expect((await redeem(bad)).status).toBe(400)
    // 哈希经过浏览器，不能当作凭据用
    expect((await open(`/login/google/finish?code=${code}`, `login=${sha256(verifier)}`)).status).toBe(400)
    const { token } = (await (await redeem({ code, verifier })).json()) as { token: string }
    expect(await t.api('/me', { token })).toMatchObject({ email: 'phone@gmail.com', google: true, phoneOnly: false })
    expect((await redeem({ code, verifier })).status).toBe(400)

    // 出错也回到 App 里说明，不把人留在网页上
    const u = await t.human('phone-other')
    const again = await begin(`?app=${sha256(verifier)}`)
    const refused = await callback({ state: again.state, id_token: identity({ nonce: again.state, sub: 'g-phone2', email: u.email, email_verified: true }) })
    expect(new URL(refused.headers.get('Location')!).searchParams.get('error')).toContain('Google 不能确认')
    for (const bad of ['', 'short', `${sha256(verifier)}!`]) expect((await open(`/login/google?app=${encodeURIComponent(bad)}`)).status).toBe(400)
  })

  it('邮箱登录停用，只留审核用的演示账号；登录后仍能绑定邮箱，绑定的验证码不能拿来登录', async () => {
    expect(await t.api('/auth/methods')).toEqual({ email: false })
    for (const path of ['/login', '/login?by=email']) expect(await (await open(path)).text()).not.toContain('邮箱')

    const d = device()
    const old = await t.human('closed')
    const sent = t.sent.length
    const refused = await d.send(old.email)
    expect([refused.status, await refused.json()]).toEqual([403, { error: 'email_login_closed', message: '邮箱验证码登录已停用，请通过 Google 或 Apple 登录' }])
    const page = await d.form('/login/code', { email: old.email })
    expect([page.status, await page.text()]).toEqual([403, expect.stringContaining('已停用')])
    expect(t.sent.length).toBe(sent)

    // 自己申请绑定用的验证码，换不来登录状态
    const request = async (email: string) => ({ email, ...(await old.post('/auth/email/request', { email })), code: t.codeFor(email) })
    const code = await request(old.email)
    expect((await d.verify(code)).status).toBe(403)
    expect((await d.form('/login', code)).status).toBe(403)

    const { user: { id }, email } = await login({ sub: 'g-bind', name: '没有邮箱' })
    expect(email).toBeNull()
    const token = await createSession(t.app.db, id)
    const { challenge } = await t.api('/auth/email/request', { method: 'POST', token, json: { email: 'bind@example.com' } })
    expect(await t.api('/me/email', { method: 'POST', token, json: { email: 'bind@example.com', challenge, code: t.codeFor('bind@example.com') } })).toEqual({ email: 'bind@example.com' })

    const review = (await (await d.send('Review@example.com')).json()) as LoginChallenge
    expect((await d.verify({ email: 'review@example.com', challenge: review.challenge, code: '246810' })).status).toBe(200)
  })

  describe('苹果', () => {
    const ident = (state: string, claims: Record<string, unknown>) => identity({ iss: 'https://appleid.apple.com', aud: 'apple-web', nonce: state, ...claims })

    it('网页登录：和 iPhone 上是同一个账号，第一次带来的名字用作昵称', async () => {
      expect(await (await open('/login?next=/download')).text()).toContain('href="/login/apple?next=%2Fdownload"')
      const { url, state, cookie } = await begin('?next=/download', 'apple')
      expect(url.origin).toBe('https://appleid.apple.com')
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        client_id: 'apple-web', redirect_uri: `${t.url}/login/apple/callback`, response_type: 'code id_token', response_mode: 'form_post', scope: 'name email', nonce: state,
      })
      const user = JSON.stringify({ name: { firstName: '小满', lastName: '林' }, email: 'evil@example.com' })
      const hidden = { sub: 'a-web', email: 'x9@privaterelay.appleid.com', email_verified: 'true', is_private_email: 'true' }
      const back = await callback({ state, code: 'unused', id_token: ident(state, hidden), user }, 'apple')
      expect(back.headers.get('Location')).toMatch(/^\/login\/apple\/finish\?code=[\w-]{43}$/)
      const done = await open(back.headers.get('Location')!, cookie)
      expect(done.headers.get('Location')).toBe('/download')
      const mine = await me(done)
      expect(mine).toMatchObject({ user: { displayName: '林小满' }, email: null, apple: true, phoneOnly: false })

      const nonce = 'p'.repeat(32)
      const identityToken = identity({ iss: 'https://appleid.apple.com', aud: 'com.wsw.whatsagent', nonce: createHash('sha256').update(nonce).digest('hex'), sub: 'a-web' })
      const phone = (await (await t.call('/api/auth/apple', { method: 'POST', json: { identityToken, nonce } })).json()) as { user: { id: string } }
      expect(phone.user.id).toBe(mine.user.id)
    })

    it('桌面版：在系统浏览器里登录，登录码交到本机端口', async () => {
      const { state, cookie } = await begin('?port=54321', 'apple')
      expect((await callback({ state, error: 'user_cancelled_authorize' }, 'apple')).headers.get('Location')).toBe('http://127.0.0.1:54321/login')
      const known = await t.human('apple-desktop')
      const back = await callback({ state, id_token: ident(state, { sub: 'a-desktop', email: known.email, email_verified: true }) }, 'apple')
      const code = new URL(back.headers.get('Location')!).searchParams.get('code')
      expect((await me(await open(`/login/apple/finish?code=${code}`, cookie))).user.id).toBe(known.id)
      expect(await (await open('/login/apple', '', 'AgentIM/0.9.0 Electron/45.0.0')).text()).toContain('请更新')
    })

    it('发给 iPhone App 的、Google 签发的、属于另一次登录的令牌都不认', async () => {
      const { state } = await begin('', 'apple')
      const claims = { sub: 'a-bad' }
      for (const token of [ident(state, { ...claims, aud: 'com.wsw.whatsagent' }), ident('other', claims), ident(state, { ...claims, nonce: undefined }), identity({ ...claims, nonce: state })]) {
        expect((await callback({ state, id_token: token }, 'apple')).status).toBe(401)
      }
      // 在一家发起的登录，不能拿到另一家去完成
      expect((await callback({ state, id_token: identity({ nonce: state, sub: 'a-bad' }) }, 'google')).status).toBe(400)
      expect(await t.app.db.one("SELECT 1 FROM users WHERE apple_id = 'a-bad' OR google_id = 'a-bad'")).toBeUndefined()
    })

    it('没配置的站点不显示，用它登录过的 iPhone 用户要先绑邮箱', async () => {
      const { appleWebId } = t.app.config
      delete t.app.config.appleWebId
      try {
        expect(await (await open('/login')).text()).not.toContain('/login/apple')
        expect((await open('/login/apple')).status).toBe(404)
        expect(new URL((await open(`/login/apple?app=${'c'.repeat(43)}`)).headers.get('Location')!).searchParams.get('error')).toContain('没有开启')
        const nonce = 'q'.repeat(32)
        const identityToken = identity({ iss: 'https://appleid.apple.com', aud: 'com.wsw.whatsagent', nonce: createHash('sha256').update(nonce).digest('hex'), sub: 'a-phone' })
        const { token } = (await (await t.call('/api/auth/apple', { method: 'POST', json: { identityToken, nonce } })).json()) as { token: string }
        expect(await t.api('/me', { token })).toMatchObject({ apple: true, phoneOnly: true })
      } finally {
        if (appleWebId) t.app.config.appleWebId = appleWebId
      }
    })
  })

  it('首页和登录页都能找到隐私政策，不登录也能看', async () => {
    for (const path of ['/', '/login']) expect(await (await open(path)).text()).toContain('href="/privacy"')
    const policy = await open('/privacy')
    expect([policy.status, await policy.text()]).toEqual([200, expect.stringContaining('mailto:privacy@example.com')])
  })

  it('旧桌面版提示更新；从别的地址打开的网页先换到正式地址', async () => {
    const old = await open('/login/google', '', 'AgentIM/0.4.1 Electron/45.0.0')
    expect([old.status, await old.text()]).toEqual([400, expect.stringContaining('请更新')])
    const other = await fetch(`${t.url.replace('localhost', '127.0.0.1')}/login/google?next=/i/x`, { redirect: 'manual' })
    expect(other.headers.get('Location')).toBe(`${t.url}/login/google?moved=1&next=%2Fi%2Fx`)
  })

  it('伪造、过期、发给别的应用、属于另一次登录的令牌都不认', async () => {
    const { state } = await begin()
    const good = { nonce: state, sub: 'g-bad', ...gmail('bad') }
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    for (const token of ['x', 'a.b.c', identity(good, other), identity({ ...good, aud: 'other' }), identity({ ...good, iss: 'https://evil.example' }),
      identity({ ...good, exp: 1 }), identity({ ...good, nonce: 'other' }), identity({ ...good, nonce: undefined }), identity({ ...good, sub: '' })]) {
      expect((await callback({ state, id_token: token })).status, token).toBe(401)
    }
    expect((await callback({ state: 'unknown', id_token: identity(good) })).status).toBe(400)
    await t.app.db.run('UPDATE browser_logins SET expires_at = 1')
    expect((await callback({ state, id_token: identity(good) })).status).toBe(400)
    expect(await t.app.db.one("SELECT 1 FROM users WHERE google_id = 'g-bad'")).toBeUndefined()
    await clean(t.app)
    expect(await t.app.db.query('SELECT 1 FROM browser_logins')).toEqual([])
  })

  it('同一个 Gmail 或企业邮箱进同一个账号；别家邮箱不行', async () => {
    const claims = { sub: 'g-new', ...gmail('new') }
    const both = await Promise.all([login(claims), login(claims)])
    expect(both[0].user.id).toBe(both[1].user.id)
    expect((await login({ sub: 'g-new' })).user.id).toBe(both[0].user.id)

    const known = await t.human('known', 'known@gmail.com')
    expect((await login({ sub: 'g-known', ...gmail('Known') })).user.id).toBe(known.id)
    // 已经连着一个 Google 账号，不会被另一个顶掉
    expect(await login({ sub: 'g-second', ...gmail('known') })).toMatchObject({ email: null })

    const work = await t.human('work')
    expect((await login({ sub: 'g-work', email: work.email, email_verified: true, hd: 'example.com' })).user.id).toBe(work.id)

    const u = await t.human('outside')
    const { state } = await begin()
    const refused = await callback({ state, id_token: identity({ nonce: state, sub: 'g-out', email: u.email, email_verified: true }) })
    expect([refused.status, await refused.text()]).toEqual([409, expect.stringContaining('Apple 账号登录，或写信到 privacy@example.com 找回')])
    expect(await login({ sub: 'g-out2', email: 'nobody@example.com', email_verified: true })).toMatchObject({ email: null, google: true })
  })

  describe('头像', () => {
    const png = (n: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from([n])])
    const picture = 'https://lh3.googleusercontent.com/a/face=s96-c'
    const asked: { url?: string | undefined; key?: string | undefined }[] = []
    let photo: Buffer | undefined
    const google = createServer((req, res) => {
      asked.push({ url: req.url, key: req.headers.authorization })
      res.writeHead(photo ? 200 : 502).end(photo)
    })
    beforeAll(async () => {
      await new Promise<void>((resolve) => google.listen(0, '127.0.0.1', resolve))
      t.app.config.googlePhotosUrl = `http://:photo-key@127.0.0.1:${(google.address() as { port: number }).port}/photo`
    })
    afterAll(() => void google.close())
    const image = (id: string | undefined) => t.call(`/avatars/${id}`)

    it('登录时存下来，搜索和群成员里都带着；换了图片编号也换，取不到就保留原来的', async () => {
      photo = png(1)
      const claims = { sub: 'g-face', name: '有头像', picture, ...gmail('face') }
      const first = await login(claims)
      expect(asked).toEqual([{ url: '/photo/a/face=s256-c', key: 'Bearer photo-key' }])
      expect(first).toMatchObject({ user: { avatar: expect.any(String) } })
      const r = await image(first.user.avatar)
      expect([r.status, r.headers.get('Content-Type'), Buffer.from(await r.arrayBuffer())]).toEqual([200, 'image/png', photo])

      const friend = await t.human('friend')
      expect((await friend.get(`/users/search?q=${encodeURIComponent('有头像')}`)).users).toEqual([first.user])
      await friend.group('群', { id: first.user.id, kind: 'human' })
      const [group] = await friend.conversations()
      expect(group!.members.map((m) => m.avatar)).toEqual([undefined, first.user.avatar])

      expect((await login(claims)).user.avatar).toBe(first.user.avatar)
      photo = undefined
      expect((await login(claims)).user.avatar).toBe(first.user.avatar)
      photo = png(2)
      const changed = (await login(claims)).user.avatar
      expect(changed).not.toBe(first.user.avatar)
      expect((await image(first.user.avatar)).status).toBe(404)
      expect((await image(changed)).status).toBe(200)
    })

    it('以前关掉过头像的，再登录也不替他打开', async () => {
      photo = png(3)
      const claims = { sub: 'g-shy', picture, ...gmail('shy') }
      const { user } = await login(claims)
      await t.app.db.run('UPDATE users SET avatar = NULL WHERE id = $1', [user.id])
      expect((await image(user.avatar)).status).toBe(404)
      photo = png(4)
      expect((await login(claims)).user.avatar).toBeUndefined()
    })

    it('只认 Google 的图片；没有头像照样能登录', async () => {
      photo = Buffer.from('<svg onload="alert(1)"/>')
      asked.length = 0
      expect((await login({ sub: 'g-svg', picture })).user.avatar).toBeUndefined()
      expect(asked).toHaveLength(1)
      photo = png(5)
      for (const other of ['https://evil.example/a', 'http://lh3.googleusercontent.com/a', 'x', undefined]) {
        expect((await login({ sub: 'g-svg', picture: other })).user.avatar).toBeUndefined()
      }
      expect(asked).toHaveLength(1)
    })
  })
})
