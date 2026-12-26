import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { app, BrowserWindow, nativeImage, session, WebContentsView, type Rectangle, type Session, type WebContents } from 'electron'
import type { Browser, Page, Sent } from '@agent-im/bridge'
import { DESKTOP_APPS, VENDORS, wokenByDesktop, type DesktopVendor, type LocalWaker, type SiteState } from '@agent-im/protocol'
import { serveCdp } from './cdp.ts'
import { contextMenu } from './menu.ts'

/**
 * 自带的浏览器：每个 Bot 的网站一个页面，登录信息各存各的，和主窗口、和主人平时用的浏览器都不相通。
 * 主人登录一次，之后由守护 Agent 在后台操作。平时放在一个从不显示的窗口里，主人展开聊天右侧的「网页」时，才挪进主窗口。
 * 读页面、点击、输入用现成的 agent-browser，经 cdp.ts 接到这个页面上。
 */

interface Site {
  vendor: DesktopVendor
  /** 主人没在看时页面待的地方，从不显示 */
  back: BrowserWindow
  view: WebContentsView
  web: WebContents
  /** 主人正在主窗口里看着它 */
  shown: boolean
  /** 网站没响应：正在重试，或试了几次都不行 */
  trouble?: 'retrying' | 'down'
  /** 页面根本没打开，显示的是网站的报错，要盖住 */
  blank?: boolean
  /** 这次打开缺了东西，等加载停下来再重试 */
  broken?: boolean
  /** 这次打开的是正常页面，不是报错，也不缺东西 */
  ok?: boolean
  /** 主人已经点过、写过东西，或守护 Agent 正在操作：不能重新载入，会丢掉正在写的 */
  touched?: boolean
  working?: boolean
  tries: number
  retry?: NodeJS.Timeout
  watch?: NodeJS.Timeout
  idle?: NodeJS.Timeout
  /** 守护 Agent 正在做的这一步。有的时候不能离开这个网站 */
  step?: string
  /** 刚做完的结果 */
  result?: { ok: boolean; text: string }
  stop?: AbortController
}

/** 只有 Mac 版带着 agent-browser，守护 Agent 目前也只在 Mac 上有 */
const bin = () => (app.isPackaged ? join(process.resourcesPath, 'agent-browser') : createRequire(import.meta.url).resolve('@agent-browser/cli-darwin-arm64/bin/agent-browser'))

const siteOf = (vendor: DesktopVendor) => DESKTOP_APPS[vendor].site

/** 是这个网站，或它的子域名 */
function within(url: string, site: string) {
  if (!URL.canParse(url)) return false
  const { protocol, hostname } = new URL(url)
  return protocol === 'https:' && (hostname === site || hostname.endsWith(`.${site}`))
}

export class Sites implements Browser {
  private open = new Map<DesktopVendor, Site>()
  private known: NonNullable<LocalWaker['sites']> = {}
  private kept = new Set<DesktopVendor>()
  private file = join(app.getPath('userData'), 'sites.json')
  /** 登录状态变了 */
  private onLogin: () => void
  /** 侧边栏里要显示的变了 */
  private onDraw: () => void
  private main: () => BrowserWindow | undefined

  constructor(main: () => BrowserWindow | undefined, onLogin: () => void, onDraw: () => void) {
    this.main = main
    this.onLogin = onLogin
    this.onDraw = onDraw
    try {
      for (const [v, state] of Object.entries(JSON.parse(readFileSync(this.file, 'utf8')) as object))
        if (wokenByDesktop(v) && siteOf(v) && (state === 'in' || state === 'expired')) this.known[v] = state
    } catch {}
  }

  sites() {
    return { ...this.known }
  }

  /** 主人展开了侧边栏，或拖动了它。at 是主窗口里的位置 */
  show(vendor: DesktopVendor, at: Rectangle) {
    const win = this.main()
    if (!win) return
    for (const s of this.open.values()) if (s.vendor !== vendor) this.stash(s)
    const s = this.open.get(vendor) ?? this.create(vendor)
    clearTimeout(s.idle)
    if (!s.shown) {
      s.shown = true
      win.contentView.addChildView(s.view)
    }
    s.view.setBounds(at)
    s.view.setVisible(!s.blank)
  }

  /** 主人收起了侧边栏，或主窗口要关了：页面挪回后台，正在做的事不受影响 */
  hide() {
    for (const s of this.open.values()) this.stash(s)
  }

  private stash(s: Site) {
    if (!s.shown || s.back.isDestroyed()) return
    s.shown = false
    s.back.contentView.addChildView(s.view)
    s.view.setBounds(BACK)
    s.view.setVisible(true)
    this.rest(s)
  }

  /** 没人看、也没在做事，过一阵就关掉，不占内存 */
  private rest(s: Site) {
    clearTimeout(s.idle)
    if (!s.shown && s.step === undefined) s.idle = setTimeout(() => this.close(s), IDLE)
  }

  private close(s: Site) {
    if (this.open.get(s.vendor) !== s) return
    this.open.delete(s.vendor)
    clearInterval(s.watch)
    clearTimeout(s.retry)
    clearTimeout(s.idle)
    s.stop?.abort(new Error(CLOSED))
    if (s.shown) this.main()?.contentView.removeChildView(s.view)
    if (!s.web.isDestroyed()) s.web.close()
    if (!s.back.isDestroyed()) s.back.destroy()
  }

  act(vendor: DesktopVendor, action: 'back' | 'reload' | 'stop') {
    const s = this.open.get(vendor)
    if (!s || s.web.isDestroyed()) return
    if (action === 'stop') s.stop?.abort(new Error('你叫停了'))
    // 守护 Agent 正在操作时，不能换掉它的页面
    else if (s.step !== undefined) return
    else if (action === 'back') s.web.navigationHistory.goBack()
    else this.reload(s)
  }

  state(vendor: DesktopVendor): SiteState | null {
    const s = this.open.get(vendor)
    if (!s || s.web.isDestroyed()) return null
    const url = s.web.getURL()
    return {
      host: (URL.canParse(url) && new URL(url).host) || siteOf(vendor)!,
      canGoBack: s.web.navigationHistory.canGoBack(),
      loading: s.web.isLoadingMainFrame(),
      ...(s.blank && s.trouble ? { trouble: s.trouble } : {}),
      ...(s.step !== undefined ? { step: s.step } : {}),
      ...(s.result ? { result: s.result } : {}),
    }
  }

  async signOut(vendor: DesktopVendor) {
    const s = this.open.get(vendor)
    if (s) this.close(s)
    await partitionOf(vendor).clearStorageData()
    this.remember(vendor, undefined)
    this.onDraw()
  }

  async use(vendor: DesktopVendor, signal: AbortSignal, work: (page: Page, signal: AbortSignal) => Promise<Sent>): Promise<Sent> {
    const site = siteOf(vendor)!
    const s = this.open.get(vendor) ?? this.create(vendor)
    const { web } = s
    s.stop = new AbortController()
    const both = AbortSignal.any([signal, s.stop.signal])
    let cdp: Awaited<ReturnType<typeof serveCdp>> | undefined
    if (s.trouble) this.reload(s)
    this.step(s, '打开网页')
    try {
      // 有的网站加载很慢，有的一直在加载，所以看有没有出来文字
      for (let i = 0; i < 50 && !web.isDestroyed() && !(await hasText(web)); i++) {
        await sleep(500, undefined, { signal: both }).catch(() => both.throwIfAborted())
        await this.settled(s, both)
      }
      await this.settled(s, both)
      if (web.isDestroyed()) throw new Error(CLOSED)
      if (!within(web.getURL(), site)) {
        const left = /^https:/.test(web.getURL())
        if (left) this.remember(vendor, 'expired')
        throw new Error(left ? '要重新登录' : '网页打不开')
      }
      s.working = true
      cdp = await serveCdp(web)
      const sent = await work(new Remote(web, site, cdp.url, both, (step) => this.step(s, step), () => this.settled(s, both)), both)
      if (sent.sent || sent.busy) this.remember(vendor, 'in')
      s.result = sent.sent ? { ok: true, text: '已经提醒它回来收消息' } : sent.busy ? { ok: true, text: '它在忙，没有打扰' } : { ok: false, text: sent.reason || '没有发出去' }
      return sent
    } catch (e) {
      s.result = { ok: false, text: both.aborted ? ((both.reason as Error).message === '你叫停了' ? '已经停下' : '用了太久，已经停下') : (e as Error).message }
      throw e
    } finally {
      delete s.stop
      delete s.working
      this.step(s, undefined)
      if (cdp) {
        await agentBrowser(cdp.url, ['close']).catch(() => {})
        cdp.close()
      }
      this.rest(s)
    }
  }

  private step(s: Site, step: string | undefined) {
    if (step === undefined) delete s.step
    else {
      s.step = step
      delete s.result
      clearTimeout(s.idle)
    }
    this.onDraw()
  }

  /** 重新打开这一页。之前没打开成功的话，getURL 就是没打开的那个网址 */
  private reload(s: Site) {
    clearTimeout(s.retry)
    s.tries = 0
    if (s.trouble) s.trouble = 'retrying'
    this.onDraw()
    s.web.reload()
  }

  /** 网站没响应。Muse 的服务器常有一两成请求连不上，再试一次多半就好，所以先自己重试 */
  private fail(s: Site, again: boolean) {
    clearTimeout(s.retry)
    s.broken = false
    s.trouble = again && s.tries < RETRIES ? 'retrying' : 'down'
    if (s.trouble === 'retrying')
      s.retry = setTimeout(() => {
        if (!s.web.isDestroyed()) void s.web.loadURL(s.web.getURL()).catch(() => {})
      }, 600 * ++s.tries)
    this.cover(s)
  }

  /** 网站自己的报错盖住，露出下面我们的说明 */
  private cover(s: Site) {
    if (s.shown) s.view.setVisible(!s.blank)
    this.onDraw()
  }

  /** 网站正在重试的话，等它好了再接着做 */
  private async settled(s: Site, signal: AbortSignal) {
    while (s.trouble === 'retrying' && !s.web.isDestroyed()) await sleep(300, undefined, { signal }).catch(() => signal.throwIfAborted())
    if (s.trouble === 'down') throw new Error(`${VENDORS[s.vendor].label} 的网站没响应，过一会儿再试`)
  }

  private watchLoad(s: Site) {
    const { web } = s
    const home = (url: string) => within(url, siteOf(s.vendor)!)
    web.on('did-navigate', (_e, url, code) => {
      s.ok = code < 400
      s.broken = false
      s.touched = false
      s.blank = BUSY.has(code) && home(url)
      if (s.blank) return this.fail(s, true)
      delete s.trouble
      this.cover(s)
    })
    // -3 是被新的跳转打断，不算
    web.on('did-fail-load', (_e, code, _text, url, main) => {
      if (!main || code === -3) return
      s.blank = true
      this.fail(s, home(url))
    })
    web.on('input-event', (_e, { type }) => {
      if (type === 'mouseDown' || type === 'rawKeyDown' || type === 'keyDown') s.touched = true
    })
    web.on('did-stop-loading', () => {
      this.onDraw()
      if (s.trouble) return
      // 缺了脚本，页面多半是残的，悄悄再打开一次。一直缺就算了，有总比没有好
      if (s.broken && !s.touched && !s.working && s.tries < RETRIES) return this.fail(s, true)
      // 残的页面上可能没有「登录」按钮，不能拿来判断登录了没有
      if (s.broken && s.tries < RETRIES) s.ok = false
      s.broken = false
      s.tries = 0
    })
  }

  private remember(vendor: DesktopVendor, state: 'in' | 'expired' | undefined) {
    if (this.known[vendor] === state) return
    if (state) this.known[vendor] = state
    else delete this.known[vendor]
    writeFileSync(this.file, JSON.stringify(this.known))
    this.onLogin()
  }

  private create(vendor: DesktopVendor): Site {
    const site = siteOf(vendor)!
    const partition = partitionOf(vendor)
    if (!this.kept.has(vendor)) {
      this.kept.add(vendor)
      // 麦克风、定位、通知这些一概不给
      partition.setPermissionRequestHandler((_w, permission, done) => done(permission === 'clipboard-sanitized-write'))
      // 只去掉自己的名字，其他照实说：假装成别的浏览器，Google 反而不让登录
      partition.setUserAgent(partition.getUserAgent().replace(/ (?:WhatsAgent|@agent-im\/desktop)\/\S+/, ''))
      keepLogin(partition)
      const lost = ({ webContentsId, resourceType, url }: { webContentsId?: number; resourceType: string; url: string }) => {
        const s = this.open.get(vendor)
        // 只管刚打开时缺的：用着的时候重新载入，会丢掉正在写的东西
        if (s && !s.web.isDestroyed() && s.web.id === webContentsId && s.web.isLoading() && /^(script|stylesheet)$/.test(resourceType) && within(url, site)) s.broken = true
      }
      partition.webRequest.onCompleted((d) => BUSY.has(d.statusCode) && lost(d))
      partition.webRequest.onErrorOccurred((d) => d.error !== 'net::ERR_ABORTED' && lost(d))
    }
    const back = new BrowserWindow({ show: false, width: BACK.width, height: BACK.height, frame: false, focusable: false, skipTaskbar: true })
    const view = new WebContentsView({
      // focusOnNavigation：网页跳转时不抢走主人正在打字的焦点
      webPreferences: { session: partition, contextIsolation: true, sandbox: true, backgroundThrottling: false, focusOnNavigation: false, disableDialogs: true },
    })
    const web = view.webContents
    back.contentView.addChildView(view)
    view.setBounds(BACK)

    const s: Site = { vendor, back, view, web, shown: false, tries: 0 }
    this.open.set(vendor, s)
    s.watch = setInterval(() => void this.watchLogin(s), 1500)
    web.on('did-navigate-in-page', () => this.onDraw())
    web.on('did-start-loading', () => this.onDraw())
    this.watchLoad(s)
    guard(web, () => (s.step === undefined ? undefined : site))
    void web.loadURL(`https://${site}/`).catch(() => {})
    return s
  }

  /** 页面上还摆着「登录」按钮就是没登录。连着两次看不到才算登录好了：刚打开时按钮可能还没出来 */
  private async watchLogin(s: Site) {
    if (s.web.isDestroyed() || s.trouble || s.broken || !s.ok || s.web.isLoadingMainFrame() || !within(s.web.getURL(), siteOf(s.vendor)!) || !(await hasText(s.web))) return void this.clear.delete(s)
    const out = await s.web.executeJavaScriptInIsolatedWorld(999, [{ code: LOGIN_SHOWN }]).catch(() => undefined)
    if (out === undefined) return
    if (out) {
      this.clear.delete(s)
      if (this.known[s.vendor]) this.remember(s.vendor, 'expired')
    } else if (this.clear.has(s)) this.remember(s.vendor, 'in')
    else this.clear.add(s)
  }
  private clear = new WeakSet<Site>()
}

const LOGIN_SHOWN = `(() => {
  const words = /^(登录|登入|注册|免费注册|登录或注册|log ?in|sign ?in|sign ?up|sign up for free|continue with (google|apple|email))$/i
  return [...document.querySelectorAll('button, a, [role=button]')].some((e) => words.test((e.innerText || e.getAttribute('aria-label') || '').trim()) && e.checkVisibility() && e.getBoundingClientRect().width > 0)
})()`

const partitionOf = (vendor: DesktopVendor) => session.fromPartition(`persist:site-${vendor}`)

/** 网站后面的服务器没响应 */
const BUSY = new Set([502, 503, 504])
const RETRIES = 4
/** 后台的页面多大。和电脑上平时看的差不多，网站不会换成手机的样子 */
const BACK = { x: 0, y: 0, width: 1080, height: 760 }
/** 看完、用完再留多久。Muse 打开一次要好几秒，接着再看不用重新等 */
const IDLE = 10 * 60_000

const CLOSED = '网页被关掉了'

/** 主人只该登录一次。有的登录信息是退出就作废的，改成长期的；有变化就存盘，App 意外关掉也不会丢 */
function keepLogin(store: Session) {
  const { cookies } = store
  let timer: NodeJS.Timeout | undefined
  const save = async (filter: Electron.CookiesGetFilter) => {
    for (const { name, value, domain, hostOnly, path = '/', secure, httpOnly, sameSite, expirationDate = Date.now() / 1000 + KEEP_DAYS * 86400 } of await cookies.get(filter)) {
      const url = `http${secure ? 's' : ''}://${domain!.replace(/^\./, '')}${path}`
      await cookies.set({ url, name, value, path, secure, httpOnly, sameSite, expirationDate, ...(hostOnly ? {} : { domain }) }).catch(() => {})
    }
    store.flushStorageData()
    await cookies.flushStore()
  }
  cookies.on('changed', () => {
    clearTimeout(timer)
    timer = setTimeout(() => void save({ session: true }).catch(() => {}), 500)
  })
  // 打开加密之前存下的还是明文，重存一遍就加密了
  void save({}).catch(() => {})
}
const KEEP_DAYS = 90

const hasText = (web: WebContents): Promise<boolean> => web.executeJavaScript('!!document.body?.innerText.trim()').catch(() => false)

/** 守护 Agent 操作时不能离开这个网站，也不能开新窗口；主人自己用时不限制，用 Google 登录要跳出去 */
function guard(web: WebContents, locked: () => string | undefined) {
  contextMenu(web)
  const stay = (e: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    const site = locked()
    if (e.isMainFrame && (site ? !within(e.url, site) : !/^https?:/.test(e.url))) e.preventDefault()
  }
  web.on('will-navigate', stay)
  web.on('will-redirect', stay)
  web.setWindowOpenHandler(({ url }) => ({ action: !locked() && /^(https:|about:blank)/.test(url) ? 'allow' : 'deny' }))
  web.on('did-create-window', (child) => {
    // 弹出来的登录窗口没有顶栏，网址写在标题里
    const title = () => child.setTitle(URL.canParse(child.webContents.getURL()) ? new URL(child.webContents.getURL()).host : '')
    child.webContents.on('page-title-updated', (e) => {
      e.preventDefault()
      title()
    })
    child.webContents.on('did-navigate', title)
    guard(child.webContents, locked)
  })
}

/** 把页面上的操作交给 agent-browser */
class Remote implements Page {
  readonly site: string
  private web: WebContents
  private cdp: string
  private signal: AbortSignal
  /** 最近一次看到的页面 */
  private seen = ''
  readonly progress: (step: string) => void
  private settled: () => Promise<void>

  constructor(web: WebContents, site: string, cdp: string, signal: AbortSignal, progress: (step: string) => void, settled: () => Promise<void>) {
    this.web = web
    this.site = site
    this.cdp = cdp
    this.signal = signal
    this.progress = progress
    this.settled = settled
  }

  allows(url: string) {
    return within(url, this.site)
  }
  async open(url: string) {
    this.check()
    if (!this.allows(url)) throw new Error(`只能打开 ${this.site}`)
    // 网站自己接着跳转时会报「被打断」，打没打开看之后的页面
    await this.web.loadURL(url).catch(() => {})
    await this.settled()
  }
  async look() {
    return (this.seen = await this.run('snapshot', '-c'))
  }
  label(ref: string) {
    const line = this.seen.split('\n').find((l) => l.includes(`ref=${ref}]`) || l.includes(`ref=${ref},`)) ?? ''
    const name = /"((?:[^"\\]|\\.)*)"/.exec(line)?.[1]?.trim() ?? ''
    return name.length > 14 ? `${name.slice(0, 14)}…` : name
  }
  async screenshot() {
    await this.settled()
    this.check()
    // 窗口被别的挡住时 capturePage 会失败
    const { data } = await this.web.debugger.sendCommand('Page.captureScreenshot', { format: 'png' })
    return nativeImage.createFromBuffer(Buffer.from(data, 'base64')).resize({ width: 1100 }).toPNG()
  }
  async click(ref: string) {
    await this.run('click', `@${ref}`)
  }
  async type(ref: string, text: string) {
    await this.run('click', `@${ref}`)
    // 整段放进去：逐字输入的话，换行会变成发送
    await this.run('keyboard', 'inserttext', text)
    // 没点中输入框时它也不报错，所以看一眼写进去没有，免得以为发过了
    const start = text.trim().split('\n')[0]!.slice(0, 12)
    if (!(await this.look()).includes(start)) throw new Error('没有写进输入框，再看一眼页面')
  }
  async press(key: string) {
    await this.run('press', key.replace(/^(?:cmdorctrl|cmd|command)\+/i, 'Meta+').replace(/^(?:return|enter)$/i, 'Enter'))
  }
  async scroll(direction: 'up' | 'down') {
    await this.run('scroll', direction, '600')
  }

  private check() {
    this.signal.throwIfAborted()
    if (this.web.isDestroyed()) throw new Error(CLOSED)
    if (!this.allows(this.web.getURL())) throw new Error('页面已经不在这个网站了，可能要重新登录')
  }

  private async run(...args: string[]) {
    await this.settled()
    this.check()
    // 它没有「后面都是文字」的写法，以 - 开头会被当成参数
    if (args.at(-1)!.startsWith('-') && args[0] === 'keyboard') throw new Error('文字不能以 - 开头')
    return agentBrowser(this.cdp, args, this.signal)
  }
}

/** 主人自己也可能装了 agent-browser：不读他的设置，也不和他的混在一起 */
function agentBrowser(cdp: string, args: string[], signal?: AbortSignal): Promise<string> {
  const dir = join(app.getPath('userData'), 'ab')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const config = join(dir, 'config.json')
  writeFileSync(config, '{}')
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('AGENT_BROWSER_'))),
    AGENT_BROWSER_CDP: cdp,
    AGENT_BROWSER_CONFIG: config,
    AGENT_BROWSER_SOCKET_DIR: dir,
    AGENT_BROWSER_IDLE_TIMEOUT_MS: '300000',
    AGENT_BROWSER_NO_VERSION_CHECK: '1',
  }
  return new Promise((ok, no) =>
    execFile(bin(), ['--session', 'site', ...args], { env, timeout: 20_000, maxBuffer: 1 << 26, ...(signal ? { signal } : {}) }, (e, out, err) => (e ? no(new Error((err || out).trim().slice(0, 300) || e.message)) : ok(out))),
  )
}
