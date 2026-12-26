import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { app, BrowserWindow, ipcMain, nativeImage, session, WebContentsView, type Session, type WebContents } from 'electron'
import type { Browser, Page, Sent } from '@agent-im/bridge'
import { DESKTOP_APPS, VENDORS, WAKERS, wokenByDesktop, type DesktopVendor, type LocalWaker } from '@agent-im/protocol'
import { serveCdp } from './cdp.ts'
import { contextMenu } from './menu.ts'
import { BAR_HEIGHT, barPage, ICONS, type Bar } from './site-bar.ts'

/**
 * 自带的浏览器：每个 Bot 的网站一个窗口，登录信息各存各的，和主窗口、和主人平时用的浏览器都不相通。
 * 主人登录一次，之后由守护 Agent 操作。窗口是看得见的，但不抢焦点。
 * 读页面、点击、输入用现成的 agent-browser，经 cdp.ts 接到这个窗口上。
 */

interface Site {
  vendor: DesktopVendor
  /** 外面的窗口，自己只画顶栏，见 site-bar.ts */
  win: BrowserWindow
  web: WebContents
  /** 主人自己打开的，或守护 Agent 打开后他点进来看了：用完不关 */
  mine: boolean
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
  private windows = new Map<DesktopVendor, Site>()
  private known: NonNullable<LocalWaker['sites']> = {}
  private kept = new Set<DesktopVendor>()
  private file = join(app.getPath('userData'), 'sites.json')
  private onChange: () => void

  constructor(onChange: () => void) {
    this.onChange = onChange
    try {
      for (const [v, state] of Object.entries(JSON.parse(readFileSync(this.file, 'utf8')) as object))
        if (wokenByDesktop(v) && siteOf(v) && (state === 'in' || state === 'expired')) this.known[v] = state
    } catch {}
    ipcMain.on('site:do', (e, action: unknown) => {
      const s = [...this.windows.values()].find((s) => s.win.webContents === e.sender)
      if (!s) return
      if (action === 'ready') this.draw(s)
      if (action === 'back') s.web.navigationHistory.goBack()
      if (action === 'reload') s.web.reload()
      if (action === 'stop') s.stop?.abort(new Error('你叫停了'))
      if (action === 'close') s.win.close()
    })
  }

  sites() {
    return { ...this.known }
  }

  /** 主人点了「登录」或「打开网页」 */
  open(vendor: DesktopVendor) {
    const s = this.windows.get(vendor) ?? this.create(vendor)
    s.mine = true
    if (s.win.isMinimized()) s.win.restore()
    s.win.show()
    s.web.focus()
  }

  async signOut(vendor: DesktopVendor) {
    this.windows.get(vendor)?.win.close()
    await partitionOf(vendor).clearStorageData()
    this.remember(vendor, undefined)
  }

  async use(vendor: DesktopVendor, signal: AbortSignal, work: (page: Page, signal: AbortSignal) => Promise<Sent>): Promise<Sent> {
    const site = siteOf(vendor)!
    const s = this.windows.get(vendor) ?? this.create(vendor)
    const { web } = s
    s.stop = new AbortController()
    const both = AbortSignal.any([signal, s.stop.signal])
    let cdp: Awaited<ReturnType<typeof serveCdp>> | undefined
    this.show(s, '打开网页')
    if (!s.win.isVisible()) s.win.showInactive()
    try {
      // 有的网站加载很慢，有的一直在加载，所以看有没有出来文字
      for (let i = 0; i < 50 && !web.isDestroyed() && !(await hasText(web)); i++) await sleep(500, undefined, { signal: both }).catch(() => both.throwIfAborted())
      if (web.isDestroyed()) throw new Error(CLOSED)
      if (!within(web.getURL(), site)) {
        const left = /^https:/.test(web.getURL())
        if (left) this.remember(vendor, 'expired')
        throw new Error(left ? '要重新登录' : '网页打不开')
      }
      cdp = await serveCdp(web)
      const sent = await work(new Remote(web, site, cdp.url, both, (step) => this.show(s, step)), both)
      if (sent.sent || sent.busy) this.remember(vendor, 'in')
      s.result = sent.sent ? { ok: true, text: '已经提醒它回来收消息' } : sent.busy ? { ok: true, text: '它在忙，没有打扰' } : { ok: false, text: sent.reason || '没有发出去' }
      return sent
    } catch (e) {
      s.result = { ok: false, text: both.aborted ? ((both.reason as Error).message === '你叫停了' ? '已经停下' : '用了太久，已经停下') : (e as Error).message }
      throw e
    } finally {
      delete s.stop
      this.show(s, undefined)
      if (cdp) {
        await agentBrowser(cdp.url, ['close']).catch(() => {})
        cdp.close()
      }
      // 停一下，让人看清结果
      setTimeout(() => {
        if (s.step !== undefined || s.win.isDestroyed()) return
        if (!s.mine) return s.win.close()
        delete s.result
        this.draw(s)
      }, 5000)
    }
  }

  private show(s: Site, step: string | undefined) {
    if (step === undefined) delete s.step
    else {
      s.step = step
      delete s.result
    }
    this.draw(s)
  }

  /** 更新顶栏 */
  private draw({ vendor, win, web, step, result }: Site) {
    if (win.isDestroyed() || web.isDestroyed()) return
    const url = URL.canParse(web.getURL()) ? new URL(web.getURL()) : undefined
    const label = VENDORS[vendor].label
    const bar: Bar = {
      name: label,
      icon: ICONS[vendor] ?? '',
      host: url?.host || siteOf(vendor)!,
      canGoBack: web.navigationHistory.canGoBack(),
      ...(step !== undefined
        ? { status: 'working', text: step }
        : result
          ? { status: result.ok ? 'done' : 'failed', text: result.text }
          : this.known[vendor] === 'in'
            ? { status: 'in', text: '已登录' }
            : { status: 'out', text: this.known[vendor] ? '登录过期了，重新登录一次' : `登录一次，之后 ${WAKERS.claude} 会在这里提醒它` }),
    }
    win.setTitle(`${label} · ${bar.host}`)
    win.webContents.send('site:bar', bar)
  }

  private remember(vendor: DesktopVendor, state: 'in' | 'expired' | undefined) {
    if (this.known[vendor] === state) return
    if (state) this.known[vendor] = state
    else delete this.known[vendor]
    writeFileSync(this.file, JSON.stringify(this.known))
    const s = this.windows.get(vendor)
    if (s) this.draw(s)
    this.onChange()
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
    }
    const win = new BrowserWindow({
      name: `site-${vendor}`,
      windowStatePersistence: true,
      width: 1080,
      height: 760,
      minWidth: 640,
      minHeight: 420,
      show: false,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: (BAR_HEIGHT - 14) / 2 },
      vibrancy: 'sidebar',
      webPreferences: { preload: join(import.meta.dirname, '../preload/site.cjs'), contextIsolation: true, sandbox: true },
    })
    const view = new WebContentsView({ webPreferences: { session: partition, contextIsolation: true, sandbox: true, backgroundThrottling: false } })
    const web = view.webContents
    win.contentView.addChildView(view)
    const fit = () => {
      const { width, height } = win.getContentBounds()
      view.setBounds({ x: 0, y: BAR_HEIGHT, width, height: height - BAR_HEIGHT })
    }
    fit()
    win.on('resize', fit)

    const s: Site = { vendor, win, web, mine: false }
    this.windows.set(vendor, s)
    win.on('focus', () => (s.mine = true))
    const timer = setInterval(() => void this.watchLogin(s), 1500)
    win.on('closed', () => {
      clearInterval(timer)
      this.windows.delete(vendor)
      s.stop?.abort(new Error(CLOSED))
      if (!web.isDestroyed()) web.close()
    })
    // 登录时会跳去别的网站，顶栏一直写着现在在哪，输密码前看得到
    const redraw = () => this.draw(s)
    web.on('did-navigate', redraw)
    web.on('did-navigate-in-page', redraw)
    guard(web, () => (s.step === undefined ? undefined : site))
    void win.loadURL(barPage())
    void web.loadURL(`https://${site}/`).catch(() => {})
    return s
  }

  /** 页面上还摆着「登录」按钮就是没登录。连着两次看不到才算登录好了：刚打开时按钮可能还没出来 */
  private async watchLogin(s: Site) {
    if (s.web.isDestroyed() || s.web.isLoadingMainFrame() || !within(s.web.getURL(), siteOf(s.vendor)!) || !(await hasText(s.web))) return void this.clear.delete(s)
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

const CLOSED = '窗口被关掉了'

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

  constructor(web: WebContents, site: string, cdp: string, signal: AbortSignal, progress: (step: string) => void) {
    this.web = web
    this.site = site
    this.cdp = cdp
    this.signal = signal
    this.progress = progress
  }

  allows(url: string) {
    return within(url, this.site)
  }
  async open(url: string) {
    this.check()
    if (!this.allows(url)) throw new Error(`只能打开 ${this.site}`)
    // 网站自己接着跳转时会报「被打断」，打没打开看之后的页面
    await this.web.loadURL(url).catch(() => {})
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

  private run(...args: string[]) {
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
