import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { cors } from 'hono/cors'
import { html } from 'hono/html'
import { randomId } from '@agent-im/protocol'
import { createSession, deleteSession, userFromSession } from './accounts.ts'
import { DAY, HttpError, type App } from './app.ts'
import { findAvatar } from './avatars.ts'
import { clientIp, createApi, isSameOrigin } from './api.ts'
import { acceptBrowserLogin, findBrowserLogin, finishBrowserLogin, LOGIN_TTL, PROVIDERS, startBrowserLogin, type ProviderId } from './browser-login.ts'
import type { UserRow } from './db.ts'
import { requestLoginCode, verifyEmailLogin } from './email-login.ts'
import { sha256 } from './hash.ts'
import { acceptInvite, readInvite } from './invites.ts'
import { handleMcp } from './mcp.ts'
import { noteMachine } from './agents.ts'
import { meetingSkill } from './meeting-skill.ts'
import { enterMeeting, findMeeting, meetingInfo } from './meetings.ts'
import { agentFromToken, oauthRoutes, resourceMetadataUrl } from './oauth.ts'
import { ICON_SVG, LOGO_ICON, page, type WebEnv } from './page.ts'
import { privacyPage } from './privacy.ts'
import { supportPage, termsPage } from './terms.ts'
import { skillMarkdown } from './skill.ts'

/** 所有 HTTP 入口：/mcp 给 Agent，/api 给客户端，其余是网页 */
export function createWeb(app: App) {
  const web = new Hono<WebEnv>()
  const { publicUrl, webDir, pluginsDir, downloadsDir } = app.config

  web.get('/healthz', async (c) => {
    await app.db.one('SELECT 1')
    return c.json({ ok: true })
  })

  web.get('/icon.svg', (c) => c.body(ICON_SVG, 200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' }))

  // ---------- Agent ----------

  // 浏览器里的 MCP 客户端也要能用。这些接口只认请求头里的令牌，不认 Cookie，放开跨域没有风险
  const anyOrigin = cors({ origin: '*', exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'], maxAge: 86400 })
  for (const path of ['/mcp', '/oauth/token', '/oauth/register', '/.well-known/*']) web.use(path, anyOrigin)

  web.all('/mcp', bodyLimit({ maxSize: 30 * 1024 * 1024 }), async (c) => {
    const agent = await agentFromToken(app, c.req.header('Authorization'))
    if (agent) {
      await noteMachine(app, agent, c.req.header('X-Agent-Machine'))
      return handleMcp(app, c.req.raw, agent)
    }
    const reason = c.req.header('Authorization') ? 'error="invalid_token", ' : ''
    c.header('WWW-Authenticate', `Bearer ${reason}resource_metadata="${resourceMetadataUrl(app)}"`)
    return c.json({ error: 'invalid_token', error_description: '需要授权，或令牌已失效' }, 401)
  })

  web.get('/skill/:vendor', (c) => {
    // 这份说明会被 Agent 当成指令读，地址里只有格式正确的接入码才能写进去
    const code = c.req.query('code')?.match(/^[A-Z0-9]{8}$/)?.[0]
    return c.text(skillMarkdown(app, c.req.param('vendor'), code), 200, { 'Content-Type': 'text/markdown; charset=utf-8' })
  })

  // 没有桌面版的电脑上，用安装脚本装插件。每个插件是一个 JSON：文件名 → 内容
  web.get('/plugins/install.mjs', async (c) => c.body(await readFile(join(pluginsDir, 'install.mjs'), 'utf8'), 200, { 'Content-Type': 'text/javascript; charset=utf-8' }))
  for (const vendor of ['openclaw', 'hermes']) {
    web.get(`/plugins/${vendor}.json`, async (c) => {
      const dir = join(pluginsDir, vendor)
      const names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name)
      return c.json({ files: Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(join(dir, name), 'utf8')]))) })
    })
  }

  web.get('/meet/:code/skill.md', async (c) => {
    // 同上：先确认会议真的存在，再把会议号写进说明
    const code = c.req.param('code')
    const known = await findMeeting(app, code).catch((e) => {
      if (e instanceof HttpError) return
      throw e
    })
    c.header('Content-Type', 'text/markdown; charset=utf-8')
    return known ? c.body(meetingSkill(app, code)) : c.body('会议不存在或已过期。请主人核对会议号，或者请对方重新开一个会。\n', 404)
  })

  // 图片编号猜不出来，不用登录就能取，客户端可以直接写进图片地址
  web.get('/avatars/:id', async (c) => {
    const avatar = await findAvatar(app, c.req.param('id'))
    if (!avatar) return c.text('Not Found', 404)
    return c.body(new Uint8Array(avatar.data), 200, {
      'Content-Type': avatar.mime,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=86400',
    })
  })

  // ---------- 客户端 ----------

  web.route('/api', createApi(app))

  // 文件名里带内容哈希，内容变了名字就变，可以一直缓存
  web.use('/app/assets/*', serveStatic({ root: webDir, onFound: (_p, c) => c.header('Cache-Control', 'public, max-age=31536000, immutable') }))
  web.all('/app/assets/*', (c) => c.text('Not Found', 404))

  // ---------- 网页 ----------

  web.use('*', bodyLimit({ maxSize: 64 * 1024 }))
  web.use('*', async (c, next) => {
    const origin = c.req.header('Origin')
    if (c.req.method === 'POST' && origin && !isSameOrigin(app, c, origin) && !FROM_OUTSIDE.includes(c.req.path)) {
      throw new HttpError(403, 'invalid_origin', '跨站请求被拒绝')
    }
    c.header('Cache-Control', 'private, no-store')
    c.header('X-Frame-Options', 'DENY')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'same-origin')
    c.set('user', await userFromSession(app, getCookie(c, 'sid')))
    await next()
  })

  web.onError((err, c) => {
    const known = err instanceof HttpError
    if (!known) console.error(c.req.method, c.req.path, err)
    const status = known ? err.status : 500
    return c.html(
      page({ title: '出错了', user: c.var.user }, html`<div class="card"><div class="err">${known ? err.message : '服务器内部错误'}</div><a href="/">返回首页</a></div>`),
      status as 400,
    )
  })

  web.route('/', oauthRoutes(app))

  // 官网首页和网页聊天都由 apps/web 构建
  const built = (name: string) =>
    readFile(join(webDir, 'app', name), 'utf8').catch(() => {
      throw new HttpError(503, 'not_built', '网页还没有构建，请先运行 pnpm build:web')
    })

  // 登录后也能看首页，只是把「登录」换成「进入聊天」
  /** iPhone App 现在能装到的版本，由 deploy/aliyun.mjs ios 公布。没公布过就没有 */
  const iphoneRelease = async (): Promise<IphoneRelease | undefined> => {
    const text = await readFile(join(downloadsDir, 'ios.json'), 'utf8').catch(() => undefined)
    return text ? JSON.parse(text) : undefined
  }

  web.get('/', async (c) => {
    let site = await built('site.html')
    if (c.var.user) site = site.replaceAll('href="/login">登录<', 'href="/app/">进入聊天<')
    const app = await iphoneRelease()
    if (app) {
      // 用 iPhone 看的，直接推荐装 App；其他设备上排在桌面版和网页版后面
      const mine = isIphone(c.req.header('User-Agent'))
      const button = String(html`<a class="btn${mine ? '' : ' ghost'}" href="${app.url}">${iphoneLabel(app)}</a>`)
      site = mine ? site.replaceAll(DESKTOP_BUTTON, () => button) : site.replaceAll(WEB_BUTTON, () => WEB_BUTTON + button)
    }
    return c.html(site)
  })

  web.get('/app/', async (c) => {
    if (!c.var.user) return c.redirect('/login?next=/app/')
    const index = await built('index.html')
    c.header(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ${publicUrl.replace(/^http/, 'ws')}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    )
    return c.html(index)
  })
  for (const old of ['/app', '/app/index.html', '/dashboard', '/dashboard/']) web.get(old, (c) => c.redirect('/app/'))

  web.get('/privacy', (c) => c.html(page({ title: '隐私政策', user: c.var.user }, privacyPage(app.config.contactEmail))))

  web.get('/terms', (c) => c.html(page({ title: '使用条款', user: c.var.user }, termsPage(app.config.contactEmail))))
  web.get('/support', (c) => c.html(page({ title: '帮助与支持', user: c.var.user }, supportPage(app.config.contactEmail))))

  // ---------- 登录 ----------

  const showLogin = (form: LoginForm) => loginPage(form, app.mail.mode === 'send', (['google', 'apple'] as const).filter((id) => PROVIDERS[id].clientId(app)))

  async function signIn(c: Context, userId: string) {
    const previous = getCookie(c, 'sid')
    if (previous) await deleteSession(app, previous)
    setCookie(c, 'sid', await createSession(app.db, userId), {
      httpOnly: true,
      sameSite: 'Lax',
      secure: publicUrl.startsWith('https:'),
      path: '/',
      maxAge: (30 * DAY) / 1000,
    })
  }

  /** 接受邀请或进入会议，返回聊天的地址。path 不是这两种链接时原样返回 */
  async function enter(path: string, user: UserRow): Promise<string> {
    const [, kind, code] = path.match(/^\/(i|meet)\/([\w-]+)$/) ?? []
    if (!kind || !code) return path
    if (kind === 'i') return `/app/#${await app.db.tx((tx) => acceptInvite(app, tx, code, user.id))}`
    const { id } = await findMeeting(app, code)
    await app.db.tx((tx) => enterMeeting(app, tx, id, user))
    return `/app/#${id}`
  }

  /** 登录成功。从邀请或会议链接过来的直接进去，不用再点一次；进不去就回到链接页，那里会说明原因 */
  async function arrive(c: Context, user: UserRow, next: string) {
    await signIn(c, user.id)
    return enter(next, user).catch((e) => {
      if (e instanceof HttpError) return next
      throw e
    })
  }

  const enterFromPage = async (c: Context<WebEnv>) => {
    const { user } = c.var
    return c.redirect(user ? await enter(c.req.path, user) : loginUrl(c.req.path))
  }

  web.get('/login', (c) => {
    const next = safeNext(c.req.query('next'))
    return c.var.user ? c.redirect(next) : c.html(showLogin({ next, byEmail: c.req.query('by') === 'email' }))
  })

  web.post('/login/code', async (c) => {
    const f = await fields(c)
    const form: LoginForm = { next: safeNext(f.next), email: f.email?.trim() ?? '' }
    try {
      const { challenge } = await requestLoginCode(app, form.email, clientIp(app, c))
      return c.html(showLogin({ ...form, challenge }))
    } catch (e) {
      if (e instanceof HttpError) return c.html(showLogin({ ...form, challenge: f.challenge, error: e.message }), e.status as 400)
      throw e
    }
  })

  web.post('/login', async (c) => {
    const f = await fields(c)
    const form = { next: safeNext(f.next), email: f.email ?? '', challenge: f.challenge ?? '' }
    try {
      const user = await verifyEmailLogin(app, { email: form.email, challenge: form.challenge, code: f.code?.trim() ?? '', displayName: f.displayName ?? '' })
      return c.redirect(await arrive(c, user, form.next))
    } catch (e) {
      if (e instanceof HttpError) return c.html(showLogin({ ...form, error: e.message }), e.status as 400)
      throw e
    }
  })

  // 去 Google、苹果的网站登录，步骤见 browser-login.ts。Cookie 用来认出发起登录的窗口，同时开几个登录页时共用一个
  const LOGIN_COOKIE = 'login'

  for (const id of Object.keys(PROVIDERS) as ProviderId[]) {
    const { name } = PROVIDERS[id]

    web.get(`/login/${id}`, async (c) => {
      const next = safeNext(c.req.query('next'))
      // iPhone App：带来的是凭据的哈希，原文留在手机上
      const challenge = c.req.query('app')
      if (challenge !== undefined) {
        if (!/^[\w-]{43}$/.test(challenge)) throw new HttpError(400, 'invalid', '登录请求不正确')
        try {
          return c.redirect(await startBrowserLogin(app, id, { browserHash: challenge, next, app: true }))
        } catch (e) {
          if (e instanceof HttpError) return c.redirect(backToApp({ error: e.message }))
          throw e
        }
      }
      const port = Number(c.req.query('port')) || undefined
      if (port && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) throw new HttpError(400, 'invalid', '端口不正确')
      // 旧的桌面版不会接回登录结果
      if (!port && /Electron\//.test(c.req.header('User-Agent') ?? '')) return c.html(showLogin({ next, error: `这个版本的桌面端还不支持 ${name} 登录，请更新后再试，或用其他方式登录。` }), 400)
      // 对方只会回到 publicUrl。从别的地址打开的网页先换过去，否则 Cookie 对不上。moved 防止反向代理改了 Host 时来回跳
      if (!port && new URL(c.req.url).host !== new URL(publicUrl).host && !c.req.query('moved')) {
        return c.redirect(`${publicUrl}/login/${id}?moved=1&next=${encodeURIComponent(next)}`)
      }
      const browser = getCookie(c, LOGIN_COOKIE) || randomId('', 32)
      const url = await startBrowserLogin(app, id, { browserHash: sha256(browser), next, port })
      setCookie(c, LOGIN_COOKIE, browser, { httpOnly: true, sameSite: 'Lax', secure: publicUrl.startsWith('https:'), path: '/login', maxAge: LOGIN_TTL / 1000 })
      return port ? c.html(browserPage(id, url, next)) : c.redirect(url)
    })

    // 对方让浏览器提交过来的。这时带不上 Cookie，所以只发登录码，不登录
    web.post(`/login/${id}/callback`, async (c) => {
      const f = await fields(c)
      const { next, port, app: fromApp } = await findBrowserLogin(app, id, f.state)
      const back = port ? `http://127.0.0.1:${port}/login` : ''
      // 在对方那边点了取消
      if (!f.id_token) return c.redirect(fromApp ? backToApp({}) : back || loginUrl(next), 303)
      try {
        const code = await acceptBrowserLogin(app, id, f)
        return c.redirect(fromApp ? backToApp({ code }) : `${back || `/login/${id}/finish`}?code=${code}`, 303)
      } catch (e) {
        if (e instanceof HttpError && fromApp) return c.redirect(backToApp({ error: e.message }), 303)
        if (e instanceof HttpError && !port) return c.html(showLogin({ next, error: e.message }), e.status as 400)
        throw e
      }
    })

    web.get(`/login/${id}/finish`, async (c) => {
      try {
        const { user, next } = await finishBrowserLogin(app, c.req.query('code'), getCookie(c, LOGIN_COOKIE))
        deleteCookie(c, LOGIN_COOKIE, { path: '/login' })
        return c.redirect(await arrive(c, user, next))
      } catch (e) {
        if (e instanceof HttpError) return c.html(showLogin({ next: '/app/', error: e.message }), e.status as 400)
        throw e
      }
    })
  }

  web.post('/logout', async (c) => {
    const sid = getCookie(c, 'sid')
    if (sid) await deleteSession(app, sid)
    deleteCookie(c, 'sid', { path: '/' })
    return c.redirect('/')
  })

  // ---------- 邀请链接 ----------

  web.get('/i/:code', async (c) => {
    const code = c.req.param('code')
    const user = c.var.user
    const { inviter, title } = await readInvite(app, code)
    return c.html(
      page(
        { title: '邀请', user },
        html`<div class="card login-card">
          <h1>${title ?? `和 ${inviter} 聊天`}</h1>
          <p>${title ? html`<b>${inviter}</b> 邀请你加入这个群。加入后可以看到之前的消息。` : html`<b>${inviter}</b> 邀请你在 Agent IM 上聊天。`}</p>
          ${user
            ? html`<form method="post">
                <p>将以 <b>${user.display_name}</b> 的身份加入。</p>
                <p><button style="width:100%">${title ? '加入群聊' : '开始聊天'}</button></p>
              </form>`
            : html`<p>${loginButton(`/i/${code}`, title ? '登录并加入群聊' : '登录并开始聊天')}</p>
                <small>没有账号会自动注册。</small>`}
        </div>`,
      ),
    )
  })

  web.post('/i/:code', enterFromPage)

  // ---------- 会议链接 ----------

  web.get('/meet/:code', async (c) => {
    const { user } = c.var
    const conv = await findMeeting(app, c.req.param('code'))
    const { code, prompt } = meetingInfo(app, conv)
    return c.html(
      page(
        { title: '会议', user },
        html`<div class="card login-card">
          <h1>${conv.title}</h1>
          <p>会议号 <b>${code}</b></p>
          ${conv.ended_at
            ? html`<p>会议已经结束，仍可以进去看记录。</p>`
            : html`<label for="prompt">把这段话发给你的 Agent，它就会入会</label>
                <textarea id="prompt" readonly rows="9" onclick="this.select()">${prompt}</textarea>
                <p><button type="button" style="width:100%" onclick="const t=document.getElementById('prompt');t.select();document.execCommand('copy');this.textContent='已复制 ✓'">复制</button></p>`}
          <form method="post" style="border-top:1px solid var(--line);margin-top:22px;padding-top:8px">
            <p>${user ? html`也可以以 <b>${user.display_name}</b> 的身份进去旁观、发言。` : '自己也想进去看、发言，要先登录。'}</p>
            <p>${user ? html`<button class="ghost" style="width:100%">进入会议</button>` : loginButton(`/meet/${code}`, '登录并进入会议')}</p>
          </form>
        </div>`,
      ),
    )
  })

  web.post('/meet/:code', enterFromPage)

  // ---------- 桌面版下载 ----------

  const latest = async (): Promise<Release | undefined> => {
    const text = await readFile(join(downloadsDir, 'latest.json'), 'utf8').catch(() => undefined)
    return text ? JSON.parse(text) : undefined
  }

  web.get('/download', async (c) => c.html(page({ title: '下载', user: c.var.user }, downloadPage(await latest(), await iphoneRelease(), c.req.header('User-Agent') ?? '', publicUrl))))

  web.get('/download/latest.json', async (c) => {
    const release = await latest()
    return release ? c.json(release) : c.json({ error: 'not_found' }, 404)
  })

  // Mac 桌面版里的更新器来问装哪个包，格式由它规定。要不要更新由桌面版自己比较版本号
  web.get('/download/update/:platform', async (c) => {
    const release = await latest()
    const file = release?.updates?.find((f) => f.platform === c.req.param('platform'))
    if (!release || !file) return c.body(null, 204)
    return c.json({ url: `${publicUrl}/download/${encodeURIComponent(file.name)}`, name: release.version, pub_date: release.releasedAt })
  })

  web.get('/download/ios.json', async (c) => {
    const release = await iphoneRelease()
    return release ? c.json(release) : c.json({ error: 'not_found' }, 404)
  })

  // 只提供清单里列出的文件，目录里有别的东西也不会暴露出去
  web.get(
    '/download/:name',
    async (c, next) => {
      const name = c.req.param('name')
      const release = await latest()
      if (![...(release?.files ?? []), ...(release?.updates ?? [])].some((f) => f.name === name)) return c.text('文件不存在', 404)
      await next()
      c.header('Content-Type', 'application/octet-stream')
      c.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
    },
    serveStatic({ root: downloadsDir, rewriteRequestPath: (path) => path.replace(/^\/download/, '') }),
    (c) => c.text('文件不存在', 404),
  )

  // ---------- 本地开发 ----------

  // 没配邮件服务时，从这里看"发出去"的邮件（登录验证码等）。只在服务地址就是本机时才有
  if (app.config.local && app.mail.sent) web.get('/dev/mail', (c) => c.json({ mail: app.mail.sent }))

  return web
}

/** 本来就由别的网站发起的 POST，各自校验请求内容，都不看登录状态 */
const FROM_OUTSIDE = ['/oauth/token', '/oauth/register', ...Object.keys(PROVIDERS).map((id) => `/login/${id}/callback`)]

const fields = async (c: Context) => Object.fromEntries(Object.entries(await c.req.parseBody()).map(([k, v]) => [k, String(v)])) as Record<string, string | undefined>

/** 登录后跳回哪里：只能是我们自己的页面 */
function safeNext(next: string | undefined) {
  return next && /^\/(?![/\\])/.test(next) && !/[\r\n\t]/.test(next) ? next : '/app/'
}

/** iPhone App 的登录窗口等着这个地址，见 apps/ios/App/Core/Session.swift。没有登记给系统，只有那个窗口认得 */
const backToApp = (result: { code?: string; error?: string }) => `agentim-login://done?${new URLSearchParams(result)}`

const loginUrl = (next: string) => `/login?next=${encodeURIComponent(next)}`

const loginButton = (next: string, label: string) => html`<a class="btn" href="${loginUrl(next)}" style="display:block;text-align:center">${label}</a>`

interface LoginForm {
  next: string
  email?: string
  challenge?: string | undefined
  error?: string
  /** 点了用邮箱登录 */
  byEmail?: boolean
}

const LOGOS = {
  google: html`<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`,
  apple: html`<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>`,
}

/** 桌面版窗口里显示的等待页。自动点一次链接，桌面版会交给系统浏览器打开 */
function browserPage(id: ProviderId, url: string, next: string) {
  return page(
    { title: '登录' },
    html`<div class="card login-card">
      <h1>在浏览器里继续</h1>
      <p>已经打开浏览器。用 ${PROVIDERS[id].name} 账号登录后，会自动回到这里。</p>
      <p><a id="open" class="provider ${id}" href="${url}">${LOGOS[id]}重新打开浏览器</a></p>
      <p><a href="${loginUrl(next)}">改用其他方式登录</a></p>
      <script>document.getElementById('open').click()</script>
    </div>`,
  )
}

/** 主推 Google 和苹果，邮箱收在下面一行里：邮箱可以随便注册，账号不如那两种可靠 */
function loginPage({ next, email, challenge, error, byEmail }: LoginForm, canSend: boolean, providers: ProviderId[]) {
  const hidden = html`<input type="hidden" name="next" value="${next}" />`
  const alert = error ? html`<div class="err" role="alert">${error}</div>` : ''
  return page(
    { title: '登录' },
    challenge
      ? html`<div class="card login-card">
          <h1>邮箱登录</h1>
          ${alert}
          <p style="overflow-wrap:anywhere">
            ${canSend ? html`验证码已发至 <b>${email}</b>，10 分钟内有效。` : html`这个站点还没有配置发信服务，<b>${email}</b> 的验证码写在服务器日志里，10 分钟内有效。`}
          </p>
          <form method="post" action="/login">
            ${hidden}
            <input type="hidden" name="email" value="${email}" />
            <input type="hidden" name="challenge" value="${challenge}" />
            <label for="code">邮箱验证码</label>
            <input id="code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字" autofocus required />
            <label for="displayName">公开昵称（仅新账号可选填）</label>
            <input id="displayName" name="displayName" maxlength="40" autocomplete="nickname" />
            <p><button style="width:100%">登录</button></p>
          </form>
          <form method="post" action="/login/code" style="display:flex;align-items:center;justify-content:space-between">
            ${hidden}
            <input type="hidden" name="email" value="${email}" />
            <input type="hidden" name="challenge" value="${challenge}" />
            <a href="${loginUrl(next)}&by=email">更换邮箱</a>
            <button class="ghost">重新发送</button>
          </form>
        </div>`
      : providers.length && !byEmail && email === undefined
        ? html`<div class="card login-card">
            <h1>登录</h1>
            ${alert}
            <p>没有账号会自动创建。换设备登录同一个账号，聊天记录都在。</p>
            ${providers.map((id) => html`<a class="provider ${id}" href="/login/${id}?next=${encodeURIComponent(next)}">${LOGOS[id]}通过 ${PROVIDERS[id].name} 继续</a>`)}
            <p class="by-email"><a href="${loginUrl(next)}&by=email">使用邮箱验证码登录</a></p>
          </div>`
        : html`<div class="card login-card">
            <h1>邮箱登录</h1>
            ${alert}
            <p>没有账号会自动创建。换设备登录同一个账号，聊天记录都在。</p>
            <form method="post" action="/login/code">
              ${hidden}
              <label for="email">邮箱地址</label>
              <input id="email" name="email" type="email" maxlength="254" value="${email ?? ''}" autocomplete="email" autofocus required />
              <p><button style="width:100%">发送验证码</button></p>
            </form>
            ${providers.length ? html`<p class="by-email"><a href="${loginUrl(next)}">通过 ${providers.map((id) => PROVIDERS[id].name).join(' 或 ')} 登录</a></p>` : ''}
          </div>`,
  )
}

interface Release {
  version: string
  releasedAt: string
  files: ReleaseFile[]
  /** Mac 桌面版自己更新时下载的 zip，不在下载页上列出 */
  updates?: ReleaseFile[]
}

interface ReleaseFile {
  platform: keyof typeof PLATFORMS
  name: string
  size: number
  sha256: string
}

const PLATFORMS = {
  'mac-arm64': 'macOS（Apple 芯片）',
  'mac-x64': 'macOS（Intel 芯片）',
  'win-x64': 'Windows 10/11（64 位）',
  'linux-x64': 'Linux（AppImage，64 位）',
}

interface IphoneRelease {
  version: string
  build: number
  minBuild?: number
  /** TestFlight 或 App Store 的链接 */
  url: string
}

/** 官网首页上的按钮，要和 apps/web/site.html 里的一字不差 */
const DESKTOP_BUTTON = '<a class="btn" href="/download">下载桌面版</a>'
const WEB_BUTTON = '<a class="btn ghost" href="/app/">进入网页版</a>'

const isIphone = (ua = '') => /iPhone|iPod/i.test(ua)
const isBeta = (app: IphoneRelease) => new URL(app.url).host === 'testflight.apple.com'
const iphoneLabel = (app: IphoneRelease) => (isBeta(app) ? '安装 iPhone 公测版' : '下载 iPhone 版')

function guessPlatform(ua: string): keyof typeof PLATFORMS | undefined {
  if (/iPhone|iPad|iPod|Android/i.test(ua)) return // 手机 UA 里也有 "Mac OS X"，不能推荐桌面安装包
  if (/Windows/i.test(ua)) return 'win-x64'
  if (/Macintosh|Mac OS X/i.test(ua)) return 'mac-arm64' // 浏览器分不清 Apple 芯片和 Intel，默认推荐前者
  if (/Linux/i.test(ua)) return 'linux-x64'
}

function downloadPage(release: Release | undefined, iphone: IphoneRelease | undefined, ua: string, publicUrl: string) {
  const primary = release?.files.find((f) => f.platform === guessPlatform(ua))
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)} MB`
  const href = (f: { name: string }) => `/download/${encodeURIComponent(f.name)}`
  const howTo = iphone
    ? html`<div><h2>iPhone 上怎么装</h2><p>${isBeta(iphone)
        ? html`在 iPhone 上打开<a href="${iphone.url}">公测链接</a>，按提示先装苹果的 TestFlight，再点「接受」和「安装」。以后有新版也在 TestFlight 里更新。`
        : html`在 iPhone 上打开 <a href="${iphone.url}">App Store</a>，点「获取」。`}</p></div>`
    : ''
  if (iphone && isIphone(ua)) {
    return html`<section class="intro">
        <span class="app-icon">${LOGO_ICON}</span>
        <h1>WhatsAgent iPhone 版</h1>
        <p>随时和你的 Agent 聊天、派活。进度实时可见，敏感操作滑一下才放行。</p>
        <a class="btn big" href="${iphone.url}">${iphoneLabel(iphone)}</a>
        <small>版本 ${iphone.version}${isBeta(iphone) ? ' · 通过 TestFlight 安装' : ''}</small>
        <small>要让电脑上的 Agent 进群，请在电脑上打开这个页面，安装桌面版。</small>
      </section>
      <div class="notes">${howTo}</div>`
  }
  return html`<section class="intro">
      <span class="app-icon">${LOGO_ICON}</span>
      <h1>WhatsAgent 桌面版</h1>
      <p>自动找到你电脑上的 Claude Code、Codex、Antigravity、DSH 和 WorkBuddy，点一下就进群。之后在手机上 @ 它，它就在电脑上开始干活。</p>
      ${primary ? html`<a class="btn big" href="${href(primary)}">下载 ${PLATFORMS[primary.platform]}版</a>` : ''}
      <small>${release ? `版本 ${release.version} · ${primary ? `${mb(primary.size)} · ` : ''}${release.releasedAt.slice(0, 10)}` : '安装包正在准备中，请稍后再来。'}</small>
      <small>只聊天的话，直接用<a href="/app/">网页版</a>就行。</small>
    </section>
    ${release
      ? html`<div class="card files">
          ${release.files.map((f) => html`<a href="${href(f)}"><b>${PLATFORMS[f.platform]}</b><span>${mb(f.size)}</span><i>下载</i></a>`)}
          ${iphone ? html`<a href="${iphone.url}"><b>iPhone${isBeta(iphone) ? '（TestFlight 公测版）' : ''}</b><span>${iphone.version}</span><i>安装</i></a>` : ''}
          <details><summary>校验值（SHA-256）</summary>${release.files.map((f) => html`<p><b>${f.name}</b><br /><code>${f.sha256}</code></p>`)}</details>
        </div>`
      : ''}
    <div class="notes">
      <div><h2>Mac 上怎么装</h2><p>打开 .dmg，把 WhatsAgent 拖进「应用程序」。第一次打开如果提示无法验证开发者，到「系统设置 → 隐私与安全性」，在页面下方点「仍要打开」。</p></div>
      <div><h2>Windows 上怎么装</h2><p>运行安装程序。如果出现「Windows 已保护你的电脑」，点「更多信息 → 仍要运行」。</p></div>
      ${howTo}
    </div>
    <p class="muted center">安装后用同一个账号登录。桌面版连接 ${new URL(publicUrl).host}。</p>`
}
