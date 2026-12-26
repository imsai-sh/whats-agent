import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { app, BrowserWindow, nativeImage, session, type Session, type WebContents } from 'electron'
import type { Browser, Page } from '@agent-im/bridge'
import { DESKTOP_APPS, VENDORS, type DesktopVendor } from '@agent-im/protocol'
import { serveCdp } from './cdp.ts'
import { contextMenu } from './menu.ts'

/**
 * 自带的浏览器：每个 Bot 的网站一个窗口，登录信息各存各的，和主窗口、和主人平时用的浏览器都不相通。
 * 主人登录一次，之后由守护 Agent 操作。窗口是看得见的，但不抢焦点。
 * 读页面、点击、输入用现成的 agent-browser，经 cdp.ts 接到这个窗口上。
 */

interface Site {
  win: BrowserWindow
  /** 主人自己打开的，或守护 Agent 打开后他点进来看了：用完不关 */
  mine: boolean
  /** 守护 Agent 正在操作，不能离开这个网站 */
  working: boolean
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
  private sites = new Map<DesktopVendor, Site>()
  private known: DesktopVendor[]
  private kept = new Set<DesktopVendor>()
  private file = join(app.getPath('userData'), 'sites.json')
  private onChange: () => void

  constructor(onChange: () => void) {
    this.onChange = onChange
    try {
      this.known = (JSON.parse(readFileSync(this.file, 'utf8')) as DesktopVendor[]).filter((v) => DESKTOP_APPS[v]?.site)
    } catch {
      this.known = []
    }
  }

  opened() {
    return [...this.known]
  }

  /** 主人点了「登录」或「打开网页」 */
  open(vendor: DesktopVendor) {
    const s = this.sites.get(vendor) ?? this.create(vendor)
    s.mine = true
    if (s.win.isMinimized()) s.win.restore()
    s.win.show()
    if (this.known.includes(vendor)) return
    this.known.push(vendor)
    writeFileSync(this.file, JSON.stringify(this.known))
    this.onChange()
  }

  async use<T>(vendor: DesktopVendor, signal: AbortSignal, work: (page: Page) => Promise<T>): Promise<T> {
    const site = siteOf(vendor)!
    const s = this.sites.get(vendor) ?? this.create(vendor)
    const web = s.win.webContents
    let cdp: Awaited<ReturnType<typeof serveCdp>> | undefined
    if (!s.win.isVisible()) s.win.showInactive()
    try {
      // 有的网站加载很慢，有的一直在加载，所以看有没有出来文字
      for (let i = 0; i < 50 && !web.isDestroyed() && !(await hasText(web)); i++) await sleep(500, undefined, { signal })
      signal.throwIfAborted()
      if (web.isDestroyed()) throw new Error(CLOSED)
      if (!within(web.getURL(), site)) throw new Error(/^https:/.test(web.getURL()) ? '要重新登录' : '网页打不开')
      s.working = true
      cdp = await serveCdp(web)
      return await work(new Remote(web, site, cdp.url, signal))
    } finally {
      s.working = false
      if (cdp) {
        await agentBrowser(cdp.url, ['close']).catch(() => {})
        cdp.close()
      }
      // 停一下，让人看清它做了什么
      if (!s.mine) setTimeout(() => !s.mine && !s.working && !s.win.isDestroyed() && s.win.close(), 3000)
    }
  }

  private create(vendor: DesktopVendor): Site {
    const site = siteOf(vendor)!
    const partition = session.fromPartition(`persist:site-${vendor}`)
    // 麦克风、定位、通知这些一概不给
    partition.setPermissionRequestHandler((_w, permission, done) => done(permission === 'clipboard-sanitized-write'))
    if (!this.kept.has(vendor)) keepLogin(partition)
    this.kept.add(vendor)
    // 只去掉自己的名字，其他照实说：假装成别的浏览器，Google 反而不让登录
    partition.setUserAgent(partition.getUserAgent().replace(/ (?:WhatsAgent|@agent-im\/desktop)\/\S+/, ''))
    const win = new BrowserWindow({
      name: `site-${vendor}`,
      windowStatePersistence: true,
      width: 1100,
      height: 760,
      show: false,
      webPreferences: { session: partition, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    })
    const s: Site = { win, mine: false, working: false }
    this.sites.set(vendor, s)
    win.on('focus', () => (s.mine = true))
    win.on('closed', () => this.sites.delete(vendor))
    // 登录时会跳去别的网站，标题里一直写着现在在哪，输密码前看得到
    guard(win, () => (s.working ? site : undefined), VENDORS[vendor].label)
    void win.loadURL(`https://${site}/`).catch(() => {})
    return s
  }
}

const CLOSED = '窗口被关掉了'

/** 主人只该登录一次。有的登录信息是退出就作废的，改成长期的；有变化就存盘，App 意外关掉也不会丢 */
function keepLogin(store: Session) {
  const { cookies } = store
  let timer: NodeJS.Timeout | undefined
  const save = async () => {
    const expirationDate = Date.now() / 1000 + KEEP_DAYS * 86400
    for (const { name, value, domain, hostOnly, path = '/', secure, httpOnly, sameSite } of await cookies.get({ session: true })) {
      const url = `http${secure ? 's' : ''}://${domain!.replace(/^\./, '')}${path}`
      await cookies.set({ url, name, value, path, secure, httpOnly, sameSite, expirationDate, ...(hostOnly ? {} : { domain }) }).catch(() => {})
    }
    store.flushStorageData()
    await cookies.flushStore()
  }
  cookies.on('changed', () => {
    clearTimeout(timer)
    timer = setTimeout(() => void save().catch(() => {}), 500)
  })
}
const KEEP_DAYS = 90

const hasText = (web: WebContents): Promise<boolean> => web.executeJavaScript('!!document.body?.innerText.trim()').catch(() => false)

/** 守护 Agent 操作时不能离开这个网站，也不能开新窗口；主人自己用时不限制，用 Google 登录要跳出去 */
function guard(win: BrowserWindow, locked: () => string | undefined, label: string) {
  const web = win.webContents
  contextMenu(web)
  const title = () => win.setTitle(`${label} · ${URL.canParse(web.getURL()) ? new URL(web.getURL()).host : ''}`)
  web.on('page-title-updated', (e) => {
    e.preventDefault()
    title()
  })
  web.on('did-navigate', title)
  const stay = (e: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    const site = locked()
    if (e.isMainFrame && (site ? !within(e.url, site) : !/^https?:/.test(e.url))) e.preventDefault()
  }
  web.on('will-navigate', stay)
  web.on('will-redirect', stay)
  web.setWindowOpenHandler(({ url }) => ({ action: !locked() && /^(https:|about:blank)/.test(url) ? 'allow' : 'deny' }))
  web.on('did-create-window', (child) => guard(child, locked, label))
}

/** 把页面上的操作交给 agent-browser */
class Remote implements Page {
  readonly site: string
  private web: WebContents
  private cdp: string
  private signal: AbortSignal

  constructor(web: WebContents, site: string, cdp: string, signal: AbortSignal) {
    this.web = web
    this.site = site
    this.cdp = cdp
    this.signal = signal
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
  look() {
    return this.run('snapshot', '-c')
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
