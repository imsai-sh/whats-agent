import { app, autoUpdater, net, powerMonitor } from 'electron'
import { isNewer, type DesktopUpdate } from '@agent-im/protocol'

const HOUR = 3_600_000
/** 装不上多半是这台电脑的问题，过一阵再试，不要每小时都重新下载一百多 MB */
const RETRY = 6 * HOUR

/**
 * 发现新版本并装上。版本以服务器的 latest.json 为准：启动时、每小时、电脑睡醒时各看一次。
 * Mac 上由 Electron 自带的更新器在后台下载，它只接受和当前应用同一个开发者签名的包；下载好后重启就装上，
 * 不重启的话下次打开也会装上。没签名的本机构建、Windows 和 Linux 装不了，只提示去下载页。
 */
export class Updater {
  state: DesktopUpdate = { current: app.getVersion(), status: 'none' }
  private checking: Promise<void> | undefined
  private failed: { version: string; at: number } | undefined
  private readonly server: URL
  private readonly onChange: () => void
  private readonly onInstallFailed: () => void
  private installing = false

  constructor(server: URL, { onChange, onInstallFailed }: { onChange: () => void; onInstallFailed: () => void }) {
    this.server = server
    this.onChange = onChange
    this.onInstallFailed = onInstallFailed
  }

  start() {
    if (process.platform === 'darwin') {
      autoUpdater.on('update-downloaded', (_e, _notes, version) => this.set('ready', version || this.state.latest))
      autoUpdater.on('update-not-available', () => this.fail(new Error('服务器上没有适合这台电脑的更新包')))
      autoUpdater.on('error', (e) => this.fail(e))
    }
    const look = () => void this.check().catch((e: Error) => console.log(`没能检查更新：${e.message}`))
    look()
    setInterval(look, HOUR)
    // 刚睡醒时网络往往还没连上
    powerMonitor.on('resume', () => setTimeout(look, 15_000))
  }

  /** 看一眼有没有新版本，有就开始下载。连不上服务器时抛错。manual：用户自己点的，上次没装上也马上重试 */
  check(manual = false): Promise<void> {
    this.checking ??= this.look(manual).finally(() => (this.checking = undefined))
    return this.checking
  }

  private async look(manual: boolean) {
    const res = await net.fetch(new URL('/download/latest.json', this.server).href, { cache: 'no-store', signal: AbortSignal.timeout(15_000) })
    // 还没发布过安装包的站点
    if (res.status === 404) return
    if (!res.ok) throw new Error(`服务器返回 ${res.status}`)
    const { version, updates } = (await res.json()) as { version: string; updates?: { platform: string }[] }
    if (!isNewer(version, this.state.current)) {
      if (this.state.status === 'manual') this.set('none')
      return
    }
    const { status, latest } = this.state
    if (status === 'downloading' || (status === 'ready' && latest === version)) return
    const platform = `mac-${process.arch}`
    const waiting = !manual && this.failed?.version === version && Date.now() - this.failed.at < RETRY
    if (process.platform !== 'darwin' || !app.isPackaged || waiting || !updates?.some((u) => u.platform === platform)) return this.set('manual', version)
    this.set('downloading', version)
    try {
      autoUpdater.setFeedURL({ url: new URL(`/download/update/${platform}`, this.server).href })
      autoUpdater.checkForUpdates()
    } catch (e) {
      this.fail(e as Error)
    }
  }

  /** 退出、装上新版本、再打开。调用前先让 Bridge 停下来 */
  install() {
    this.installing = true
    autoUpdater.quitAndInstall()
  }

  private fail(e: Error) {
    console.log(`没能自动更新：${e.message}`)
    if (this.state.latest) {
      this.failed = { version: this.state.latest, at: Date.now() }
      this.set('manual', this.state.latest)
    }
    if (this.installing) this.onInstallFailed()
  }

  private set(status: DesktopUpdate['status'], latest?: string) {
    this.state = { current: this.state.current, status, ...(latest ? { latest } : {}) }
    this.onChange()
  }
}
