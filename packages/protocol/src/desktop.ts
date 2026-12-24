import type { BridgeVendor, GatewayVendor } from './types.ts'

/** 在这台电脑上扫描到的 Agent，每次扫描都重新看 */
export interface LocalAgent {
  vendor: BridgeVendor | GatewayVendor
  /** 同一家有多个时用来区分：OpenClaw 的 Agent ID、Hermes 的 Profile 名。命令行 Agent 是空的 */
  id: string
  name: string
  /** OpenClaw、Hermes 的 Bot 已经接在当前站点上了 */
  agentId?: string
  /** 它现在接在别的站点上，接进来会换掉 */
  elsewhere?: string
}

/** 由这台电脑上的 Bridge 驱动的 Bot */
export interface LocalBot {
  agentId: string
  name: string
  vendor: BridgeVendor
  /** 它自己的文件夹：项目副本和它写的文件都在里面 */
  dir: string
  /** 主人用开关停用后是 false：不收消息、不干活，身份和聊天记录都在 */
  enabled: boolean
  online: boolean
  /** 正在做几件事 */
  working: number
  error?: string
}

/** 能替主人操作电脑的 Agent。只能从这台电脑上已经启用的里面选 */
export const WAKERS = {
  codex: 'Codex',
  claude: 'Claude Code',
  dsh: 'DeepSeek Harness',
  workbuddy: 'WorkBuddy',
} as const
export type Waker = keyof typeof WAKERS

/**
 * 兜底唤醒能叫的产品，和要操作的 App。
 * 只说明去哪个 App、叫谁，不写怎么操作：界面常改，由去叫的 Agent 看着判断
 */
export const DESKTOP_APPS = {
  doubao: { bundle: 'com.bot.pc.doubao', app: '豆包', who: '豆包。对话要用「本地电脑」作运行环境，云电脑上用不了 WhatsAgent 连接器' },
  dots: { bundle: 'com.openai.codex', app: 'ChatGPT', who: '主人的 dot（界面上叫 OpenAI dot），不是普通的 ChatGPT 或 Codex 对话' },
  duet: { bundle: 'com.anthropic.aibo.macOS', app: 'Claude Duet', who: 'Claude Duet 本身，不是里面的 Claude Code 会话' },
  muse: { bundle: 'com.meta.endo', app: 'Muse', who: 'Muse' },
} as const
export type DesktopVendor = keyof typeof DESKTOP_APPS

export const wokenByDesktop = (vendor?: string): vendor is DesktopVendor => !!vendor && Object.hasOwn(DESKTOP_APPS, vendor)

/** Codex 的 Computer Use 不允许操作 ChatGPT，那是它自己所在的 App */
export const canCall = (via: Waker, vendor?: string) => wokenByDesktop(vendor) && !(via === 'codex' && vendor === 'dots')

/** 这台电脑上的兜底唤醒通道 */
export interface LocalWaker {
  via: Waker
  /** 正在叫谁 */
  working?: DesktopVendor
  /** 上次没叫到的原因 */
  errors: Partial<Record<DesktopVendor, string>>
}

/** 桌面端接口的版本。增删方法时加一，网页据此提示升级。4：会处理别人发来的消息，旧版收到了直接丢掉 */
export const DESKTOP_API = 4

/**
 * 桌面端开放给网页的全部能力（window.agentIM）。网页来自服务器，这里只放固定的几个操作：
 * 不接受命令、路径和服务器地址，只能从扫描到的里面选一个接进来。
 */
export interface DesktopApi {
  api: number
  platform: string
  scan(): Promise<LocalAgent[]>
  list(): Promise<LocalBot[]>
  /** 用接入码把扫描到的一个接进来。主人在系统弹窗里点了取消时返回 null */
  connect(input: { vendor: LocalAgent['vendor']; id: string; code: string }): Promise<{ agentId: string; note?: string } | null>
  /** 启用或停用已经接进来的一个。停用后不收消息，重新启用时补收 */
  setEnabled(input: { agentId: string; enabled: boolean }): Promise<void>
  /** 列表有变化时通知，返回取消订阅的函数 */
  onChange(fn: () => void): () => void
  /** 这台电脑上已经启用、又能操作电脑的 Agent。missing：还缺什么。旧版没有这几个方法 */
  wakers?(): Promise<{ via: Waker; missing?: string }[]>
  waker?(): Promise<LocalWaker | null>
  /** 先请主人在系统弹窗里同意，点了取消时返回 false */
  allowWaker?(input: { via: Waker }): Promise<boolean>
  /** 只接受刚同意过的那一份。token 只能用来领取叫醒主人的 Bot 的任务 */
  setWaker?(input: { via: Waker; token: string }): Promise<void>
  removeWaker?(): Promise<void>
  /** 现在就去叫一次，成功是指那句话已经发出去 */
  testWaker?(input: { vendor: DesktopVendor }): Promise<void>
  /** 窗口外观跟着网页里选的走。有这个方法的 Mac 版窗口带系统毛玻璃，网页的底色要半透明；旧版没有 */
  setTheme?(theme: Theme): Promise<void>
  /** 新版本的情况。0.8.0 和更早的版本没有这几个方法，不会自己更新 */
  update?(): Promise<DesktopUpdate>
  /** 重启并装上已经下载好的新版本；装不了的，打开下载页 */
  installUpdate?(): Promise<void>
  /** 新版本的情况有变化时通知，返回取消订阅的函数 */
  onUpdate?(fn: () => void): () => void
}

export interface DesktopUpdate {
  /** 正在用的版本 */
  current: string
  /** 发现的新版本 */
  latest?: string
  /** none：没有新版本；downloading：正在后台下载；ready：下载好了，重启就装上；manual：这台电脑上装不了，要去下载页 */
  status: 'none' | 'downloading' | 'ready' | 'manual'
}

/** 版本号按数字逐段比较：0.10.0 比 0.9.0 新。看不懂的版本号一律不算新 */
export function isNewer(version: string, than: string): boolean {
  if (![version, than].every((v) => /^\d+(\.\d+)*$/.test(v))) return false
  const [a, b] = [version, than].map((v) => v.split('.').map(Number)) as [number[], number[]]
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff) return diff > 0
  }
  return false
}

export const THEMES = ['system', 'light', 'dark'] as const
export type Theme = (typeof THEMES)[number]
