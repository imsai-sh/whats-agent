import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, powerSaveBlocker, safeStorage, session, shell, type IpcMainInvokeEvent } from 'electron'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Bridge, Store, type Vault } from '@agent-im/bridge'
import { canCall, DESKTOP_APPS, isBridge, THEMES, VENDORS, WAKERS, wokenByDesktop, type DesktopVendor, type Theme, type Waker } from '@agent-im/protocol'
import { waitForBrowser } from './browser-login.ts'
import { useLocalUi } from './local-ui.ts'
import { contextMenu, setAppMenu } from './menu.ts'
import { Sites } from './sites.ts'
import { statusPage } from './status.ts'
import { Updater } from './updater.ts'

/**
 * 桌面端只有两件事：显示服务器上的网页，和在主进程里运行 Bridge。
 * 界面跟着服务器更新，不用重新安装；网页刷新或断网都不影响正在干的活。
 */

const server = new URL(process.env.AGENT_IM_SERVER || import.meta.env.VITE_DESKTOP_SERVER)
const home = new URL('/app/', server).href
const mac = process.platform === 'darwin'
const isOurs = (url: string) => URL.canParse(url) && new URL(url).origin === server.origin

let win: BrowserWindow | undefined
let bridge: Bridge
let updater: Updater
let sites: Sites
let awake: number | undefined

// 同时开两个会抢同一份消息
if (!app.requestSingleInstanceLock()) app.quit()
else void app.whenReady().then(start)

function start() {
  // 打包后插件在安装包的资源目录里，见 electron-builder.yml
  const plugins = app.isPackaged ? join(process.resourcesPath, 'plugins') : join(app.getAppPath(), '../../plugins')
  sites = new Sites(() => win, () => onChange(), () => win?.webContents.send('site:change'))
  bridge = new Bridge({ store: openStore(), vault, plugins, browser: sites, fetch: (url, init) => net.fetch(String(url), init), log: (m) => console.log(m), onChange })
  bridge.start()
  restoreTheme()
  updater = new Updater(server, {
    onChange: () => win?.webContents.send('update:change'),
    // 已经停下 Bridge 准备重启了却没装上：原样重开，不能停在半路
    onInstallFailed: () => {
      app.relaunch()
      app.quit()
    },
  })
  updater.start()
  setAppMenu(() => void checkUpdate())

  // 只放行网页用得到的权限
  const allowed = ['clipboard-sanitized-write', 'notifications', 'fullscreen']
  session.defaultSession.setPermissionRequestHandler((_w, permission, done, { requestingUrl }) => done(allowed.includes(permission) && isOurs(requestingUrl)))

  handle('list', () => bridge.list())
  handle('scan', () => bridge.scan(server.origin))
  handle('connect', connect)
  handle('setEnabled', (input: { agentId?: unknown; enabled?: unknown } | undefined) => {
    const { agentId, enabled } = input ?? {}
    if (typeof agentId !== 'string' || typeof enabled !== 'boolean') throw new Error('参数不正确')
    return bridge.setEnabled(agentId, enabled)
  })
  handle('wakers', () => bridge.waker.available())
  handle('waker', () => bridge.waker.state())
  handle('allowWaker', allowWaker)
  handle('setWaker', setWaker)
  handle('removeWaker', () => bridge.waker.remove())
  handle('testWaker', (input: { vendor?: unknown; prompt?: unknown } | undefined) => bridge.waker.test(input?.vendor, input?.prompt))
  handle('showSite', (input: { vendor?: unknown; at?: Partial<Record<'x' | 'y' | 'width' | 'height', unknown>> } | undefined) => {
    // 网页说的是它自己的像素，放大缩小过就要换算
    const zoom = win!.webContents.getZoomFactor()
    const [x, y, width, height] = (['x', 'y', 'width', 'height'] as const).map((k) => Math.round(Number(input?.at?.[k]) * zoom)) as [number, number, number, number]
    if (![x, y, width, height].every((n) => n >= 0 && n < 20_000)) throw new Error('参数不正确')
    sites.show(siteVendor(input?.vendor), { x, y, width, height })
  })
  handle('hideSite', () => sites.hide())
  handle('siteState', (input: { vendor?: unknown } | undefined) => sites.state(siteVendor(input?.vendor)))
  handle('siteAct', (input: { vendor?: unknown; action?: unknown } | undefined) => {
    const action = (['back', 'reload', 'stop'] as const).find((a) => a === input?.action)
    if (!action) throw new Error('参数不正确')
    sites.act(siteVendor(input?.vendor), action)
  })
  handle('signOutSite', async (input: { vendor?: unknown } | undefined) => {
    const vendor = siteVendor(input?.vendor)
    const { label } = VENDORS[vendor]
    if (await confirm(`退出 ${label} 的登录？`, `只清掉 WhatsAgent 里存的 ${DESKTOP_APPS[vendor].site} 登录信息，不影响你在别的浏览器里的登录。`, ['退出登录', '取消'])) await sites.signOut(vendor)
  })
  handle('setTheme', (theme: Theme) => {
    if (!THEMES.includes(theme)) throw new Error('参数不正确')
    nativeTheme.themeSource = theme
    writeFileSync(themeFile(), theme)
  })
  handle('update', () => updater.state)
  handle('installUpdate', installUpdate)

  createWindow()
  win!.once('show', () => void updatePlugins())
  app.on('activate', () => (win ? win.show() : createWindow()))
  app.on('second-instance', () => {
    if (!win) return createWindow()
    if (win.isMinimized()) win.restore()
    win.focus()
  })
}

const themeFile = () => join(app.getPath('userData'), 'theme')

/** 网页加载出来之前就用上次选的外观，不会先闪一下另一种颜色 */
function restoreTheme() {
  try {
    const theme = readFileSync(themeFile(), 'utf8') as Theme
    if (THEMES.includes(theme)) nativeTheme.themeSource = theme
  } catch {}
}

/** 令牌用系统钥匙串加密后存在本机 */
const vault: Vault = {
  seal: (token) => safeStorage.encryptString(token).toString('base64'),
  open: (sealed) => safeStorage.decryptString(Buffer.from(sealed, 'base64')),
}

function openStore(): Store {
  const file = join(app.getPath('userData'), 'bots.json')
  try {
    return new Store(file, vault)
  } catch (e) {
    // 换了电脑或钥匙串：原来的解不开，留着文件，重新接入
    renameSync(file, `${file}.unreadable`)
    dialog.showErrorBox('需要重新接入 Bot', `读不出保存在这台电脑上的 Bot 登录信息，请在 WhatsAgent 里重新接入。\n\n${(e as Error).message}`)
    return new Store(file, vault)
  }
}

/** 干活时不让电脑自动睡着 */
function onChange() {
  const working = bridge.waker.busy || bridge.list().some((b) => b.working)
  if (working && awake === undefined) awake = powerSaveBlocker.start('prevent-app-suspension')
  if (!working && awake !== undefined) {
    powerSaveBlocker.stop(awake)
    awake = undefined
  }
  win?.webContents.send('bridge:change')
}

// ---------- 网页能调用的操作 ----------

/** 只接受我们自己网页的请求 */
function handle(name: string, fn: (input: any) => unknown) {
  ipcMain.handle(`bridge:${name}`, (e: IpcMainInvokeEvent, input: unknown) => {
    if (e.senderFrame !== win?.webContents.mainFrame || !isOurs(e.senderFrame.url)) throw new Error('不允许的来源')
    return fn(input)
  })
}

/** 网页只能说"用这个接入码接扫描到的某一个"。连哪个服务器、跑什么命令、在哪个文件夹干活，都不由网页决定 */
async function connect(input: { vendor?: unknown; id?: unknown; code?: unknown } | undefined) {
  const { vendor, id, code } = input ?? {}
  const agent = (await bridge.scan(server.origin)).find((a) => a.vendor === vendor && a.id === id)
  if (!agent || typeof code !== 'string' || !/^[A-Z0-9]{8}$/.test(code)) throw new Error('参数不正确')
  // 命令行 Agent：主人拨开关就是同意，直接接好。Orca 不改它的配置，之后由主人在浏览器里授权。OpenClaw、Hermes 要改它们自己的配置并重启，先说清楚
  const ok =
    isBridge(agent.vendor) ||
    agent.vendor === 'orca' ||
    (await confirm(
      `把 ${VENDORS[agent.vendor].label} 里的「${agent.name}」接进来？`,
      `会给它装上 WhatsAgent 插件，${agent.vendor === 'openclaw' ? '把你登记为它的主人，' : ''}然后重启它的 Gateway。${agent.elsewhere ? `它现在接在 ${agent.elsewhere}，会改接到这里。` : ''}`,
    ))
  return ok ? bridge.connect({ server: server.origin, code, vendor: agent.vendor, id: agent.id }) : null
}

function siteVendor(vendor: unknown): DesktopVendor {
  if (typeof vendor !== 'string' || !wokenByDesktop(vendor) || !DESKTOP_APPS[vendor].site) throw new Error('参数不正确')
  return vendor
}

let allowedWaker: Waker | undefined

/** 网页只能选用哪种方式和写提示词。要用到他的浏览器和登录，所以先说清楚 */
async function allowWaker(input: { via?: unknown } | undefined) {
  const via = input?.via
  if (typeof via !== 'string' || !Object.hasOwn(WAKERS, via)) throw new Error('参数不正确')
  const name = WAKERS[via as Waker]
  const bots = (Object.keys(DESKTOP_APPS) as DesktopVendor[]).filter((v) => canCall(via as Waker, v))
  const names = (app: boolean) => bots.filter((v) => !!DESKTOP_APPS[v].bundle === app).map((v) => VENDORS[v].label).join('、')
  const front = via === 'codex' ? '' : `\n\n${via === 'claude' ? `在 WhatsAgent 自带的浏览器里登录过的，就在后台操作，聊天右侧的「网页」里看得到；没登录过的用 Chrome 里的 Claude 插件。${names(true)}` : '它'}要占用屏幕，会等你离开电脑时才做，你一回来就停。`
  const ok = await confirm(
    `让 ${name} 当守护 Agent？`,
    `Bot 有新消息却没在收时，${name} 会用你的浏览器和已登录的账号打开它的网页（${names(false)}），或操作它的桌面 App（${names(true)}），按你写的提示词，以你的名义提醒它。过程中它能看到打开的页面。${front}`,
  )
  allowedWaker = ok ? (via as Waker) : undefined
  return ok
}

function setWaker(input: { via?: unknown; token?: unknown } | undefined) {
  if (typeof input?.token !== 'string' || !allowedWaker || input.via !== allowedWaker) throw new Error('参数不正确')
  bridge.waker.set({ via: allowedWaker, server: server.origin, token: input.token })
  allowedWaker = undefined
}

/** 插件跟着桌面版更新。要重启它们的 Gateway，所以先问 */
async function updatePlugins() {
  for (const { vendor, id, name } of await bridge.outdated(server.origin).catch(() => [])) {
    if (isBridge(vendor) || vendor === 'orca') continue
    const label = VENDORS[vendor].label
    if (!(await confirm(`更新 ${label} 里的 WhatsAgent 插件？`, `「${name}」用的是旧版插件。更新后会重启 ${label} 的 Gateway，聊天记录和设置都不变。`, ['更新', '以后再说']))) continue
    const { note } = await bridge.update(vendor, id).catch((e: Error) => ({ note: `没能更新：${e.message}` }))
    if (note && win) void dialog.showMessageBox(win, { message: `${label} 的插件`, detail: note })
  }
}

async function confirm(message: string, detail: string, buttons = ['允许', '取消']) {
  if (!win) return false
  const { response } = await dialog.showMessageBox(win, { type: 'question', message, detail, buttons, defaultId: 0, cancelId: 1 })
  return response === 0
}

// ---------- 更新 ----------

/** 菜单里的「检查更新」：不管有没有新版本，都给个答复 */
async function checkUpdate() {
  if (!win) createWindow()
  const tell = (message: string, detail: string) => void dialog.showMessageBox(win!, { message, detail, buttons: ['好'] })
  try {
    await updater.check(true)
  } catch (e) {
    console.log(`没能检查更新：${(e as Error).message}`)
    return tell('没能检查更新', '连不上服务器，请稍后再试。')
  }
  const { current, latest, status } = updater.state
  if (status === 'none') return tell('已经是最新版本', `WhatsAgent ${current}`)
  if (status === 'downloading') return tell(`正在下载 WhatsAgent ${latest}`, '下载好后，窗口左侧会提示你重启。你可以继续用。')
  const ready = status === 'ready'
  const detail = ready ? `现在用的是 ${current}。重启后就是新版，登录和已接入的 Agent 都会保留。` : `现在用的是 ${current}。这台电脑上没法自动更新，请到下载页下载后重新安装。`
  if (await confirm(ready ? `WhatsAgent ${latest} 已下载好` : `有新版本 ${latest}`, detail, [ready ? '重启更新' : '去下载', '以后再说'])) installUpdate()
}

function installUpdate() {
  if (updater.state.status === 'ready') leave('重启更新', () => updater.install())
  else if (updater.state.status === 'manual') void shell.openExternal(new URL('/download', server).href)
}

// ---------- 窗口 ----------

function createWindow() {
  const w = new BrowserWindow({
    name: 'main',
    // 记住上次的位置和大小
    windowStatePersistence: true,
    width: 1200,
    height: 800,
    minWidth: 760,
    minHeight: 520,
    title: 'WhatsAgent',
    show: false,
    // Mac 上窗口底下是系统的毛玻璃，网页在上面盖一层半透明的底色；其他系统直接用网页侧栏的颜色
    ...(mac
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 20, y: 20 }, vibrancy: 'sidebar' }
      : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#17171a' : '#f7f7f8', autoHideMenuBar: true }),
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), contextIsolation: true, sandbox: true },
  })
  win = w
  w.once('ready-to-show', () => w.show())
  let retry: NodeJS.Timeout | undefined
  w.on('close', () => sites.hide())
  w.on('closed', () => {
    clearInterval(retry)
    win = undefined
  })

  // 先显示本地页面，服务器的网页准备好了再换上去，中间不会白屏
  const show = (offline: boolean) => w.loadURL(statusPage(server.host, offline))
  const open = () => void w.loadURL(home).catch(() => {})
  function offline() {
    if (retry) return
    void show(true)
    retry = setInterval(async () => {
      const ok = await net.fetch(new URL('/healthz', server).href, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false)
      if (!ok || !retry) return
      clearInterval(retry)
      retry = undefined
      open()
    }, 3000)
  }
  void show(false)
    .then(() => (import.meta.env.VITE_LOCAL_UI ? useLocalUi(w.webContents, home) : undefined))
    .then(open)

  const web = w.webContents
  contextMenu(web)
  // 未读数写在网页标题的开头，搬到程序坞图标上
  web.on('page-title-updated', (_e, title) => app.setBadgeCount(Number(/^\((\d+)\)/.exec(title)?.[1] ?? 0)))
  web.on('did-fail-load', (_e, code, _d, url, isMain) => {
    // -3 是被新的跳转打断，不算失败
    if (isMain && code !== -3 && isOurs(url)) offline()
  })
  web.on('did-navigate', (_e, url, status) => {
    // 界面重新载入了，侧边栏要由它重新打开
    sites.hide()
    if (status >= 500 && isOurs(url)) offline()
  })

  // 窗口里只能打开我们自己的网页，其他链接交给系统浏览器
  const external = (url: string) => void (/^https?:/.test(url) && shell.openExternal(url))
  const guard = (e: Electron.Event<{ url: string }>) => {
    if (isOurs(e.url)) return
    e.preventDefault()
    external(e.url)
  }
  web.on('will-navigate', (e) => {
    const url = new URL(e.url)
    if (!isOurs(e.url) || !/^\/login\/(google|apple)$/.test(url.pathname)) return guard(e)
    e.preventDefault()
    void browserLogin(url)
  })
  web.on('will-redirect', guard)

  /** 告诉服务器我们在哪个端口等，它会给一个跳去 Google 或苹果的页面，由上面的 guard 交给系统浏览器 */
  async function browserLogin(url: URL) {
    const port = await waitForBrowser((code) => {
      if (w.isDestroyed()) return
      if (w.isMinimized()) w.restore()
      w.show()
      app.focus({ steal: true })
      if (code) void w.loadURL(new URL(`${url.pathname}/finish?code=${encodeURIComponent(code)}`, server).href).catch(() => {})
    })
    url.searchParams.set('port', String(port))
    if (!w.isDestroyed()) await w.loadURL(url.href).catch(() => {})
  }
  web.setWindowOpenHandler(({ url }) => {
    external(url)
    return { action: 'deny' }
  })

  // 登录页的标题栏也要能拖动窗口，并给左上角的按钮让位
  if (mac) {
    web.on('dom-ready', () => {
      if (!web.getURL().startsWith(home)) void web.insertCSS('header{-webkit-app-region:drag;padding-left:92px!important}header a,header button{-webkit-app-region:no-drag}')
    })
  }
}

// ---------- 退出 ----------

app.on('window-all-closed', () => {
  if (!mac) app.quit()
})

let quitting = false
app.on('before-quit', (e) => {
  if (quitting || !bridge) return
  e.preventDefault()
  leave('退出', () => app.quit())
})

/** 停下 Bridge 再离开。还有任务在跑时先问一句 */
function leave(action: string, then: () => void) {
  if (quitting) return
  const busy = bridge.list().filter((b) => b.working)
  if (busy.length) {
    const choice = dialog.showMessageBoxSync({
      type: 'question',
      message: `${busy.map((b) => b.name).join('、')} 还在干活`,
      detail: `现在${action}会中断它，${action === '退出' ? '下次打开' : '重新打开'} WhatsAgent 时会重新开始。`,
      buttons: [action, '取消'],
      defaultId: 1,
      cancelId: 1,
    })
    if (choice === 1) return
  }
  quitting = true
  // 先告诉服务器任务停了，最多等 5 秒。没事可停时会立刻完成，这时还在这次退出事件里，再调 then 里的 app.quit() 会被忽略，所以隔一拍
  void Promise.race([bridge.stop(), new Promise((r) => setTimeout(r, 5000))]).finally(() => setImmediate(then))
}
