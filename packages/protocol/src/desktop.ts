import type { BridgeVendor, GatewayVendor } from './types.ts'

/** 在这台电脑上扫描到的 Agent，每次扫描都重新看 */
export interface LocalAgent {
  vendor: BridgeVendor | GatewayVendor | 'orca'
  /** 同一家有多个时用来区分：OpenClaw 的 Agent ID、Hermes 的 Profile 名、Orca 的 Bot ID。命令行 Agent 是空的 */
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

/** 默认的整段提示词。守护 Agent 收到的就是框里的原文，后面不再加别的，所以要短，也要写全 */
const guard = (where: string, how = '') => `${where}看它是不是还在用 WhatsAgent 连接器的 wait_for_messages 循环收消息。
在收，或正在干活，就别打扰。停下了就只发一次这句：
请用 WhatsAgent 连接器的 wait_for_messages 收消息，处理完后带上 cursor 继续循环收，不要停。
${how}输入框里有草稿就停下。最后回答「已发送」「它在忙」或「没有发送：原因」。`

/**
 * 守护 Agent 能看着的产品。prompt 是默认提示词，主人能逐个 Bot 整段改。
 * 有 bundle 的操作它的桌面 App（豆包只有在 App 里才能用本机的连接器），其他的都用浏览器，打开哪里由提示词说、Agent 自己理解。
 * 有 site 的能在桌面版自带的浏览器里打开：主人登录一次，之后只在这个网站里操作
 */
export const DESKTOP_APPS: Record<'doubao' | 'dots' | 'duet' | 'muse', { bundle?: string; site?: string; prompt: string }> = {
  doubao: {
    bundle: 'com.bot.pc.doubao',
    prompt: guard('打开豆包（com.bot.pc.doubao），进入收过 WhatsAgent 消息的对话，没有就新建一个，运行环境选「本地电脑」。', '用 Computer Use 操作，没有就用 orca computer 命令，一次只运行一条。'),
  },
  dots: { site: 'chatgpt.com', prompt: guard('用浏览器打开 chatgpt.com，进入我的 dot，不是普通的 ChatGPT 或 Codex 对话。') },
  duet: { prompt: guard('用浏览器打开 claude.ai，进入和 Claude Duet 的对话，不是普通的 Claude 对话。') },
  muse: { site: 'muse.ai', prompt: guard('用浏览器打开 muse.ai，进入收过 WhatsAgent 消息的对话，没有就用主对话。') },
}
export type DesktopVendor = keyof typeof DESKTOP_APPS

export const wokenByDesktop = (vendor?: string): vendor is DesktopVendor => !!vendor && Object.hasOwn(DESKTOP_APPS, vendor)

export const WAKE_PROMPT_MAX = 2000

/** Codex 的 Computer Use 不允许操作 ChatGPT；Claude 的 Chrome 插件不允许打开 Duet 的网页 */
export const canCall = (via: Waker, vendor?: string) => wokenByDesktop(vendor) && !(via === 'codex' && vendor === 'dots') && !(via === 'claude' && vendor === 'duet')

/** 这台电脑上的守护 Agent */
export interface LocalWaker {
  via: Waker
  /** 正在看着谁 */
  working?: DesktopVendor
  /** 上次没叫到的原因 */
  errors: Partial<Record<DesktopVendor, string>>
  /** 正在做的这一步，如「点「收消息」」 */
  step?: string
  /** 自带的浏览器里登录过哪些网站，没登录过的不在里面。expired：登录过，但现在要重新登录。旧版没有 */
  sites?: Partial<Record<DesktopVendor, 'in' | 'expired'>>
}

/** 桌面端接口的版本。增删方法时加一，网页据此提示升级。4：会处理别人发来的消息，旧版收到了直接丢掉。5：守护 Agent */
export const DESKTOP_API = 5

/**
 * 桌面端开放给网页的全部能力（window.agentIM）。网页来自服务器，这里只放固定的几个操作：
 * 不接受命令、路径和服务器地址，只能从扫描到的里面选一个接进来。
 */
export interface DesktopApi {
  api: number
  platform: string
  scan(): Promise<LocalAgent[]>
  list(): Promise<LocalBot[]>
  /** 用接入码把扫描到的一个接进来。主人在系统弹窗里点了取消时返回 null。Orca 的只记下在这台电脑上，没有 agentId，要等主人授权 */
  connect(input: { vendor: LocalAgent['vendor']; id: string; code: string }): Promise<{ agentId?: string; note?: string } | null>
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
  /** 现在就去看一次。sent：发了提醒；busy：它在忙，没打扰。prompt：主人写的，不传用默认的。旧版什么都不返回 */
  testWaker?(input: { vendor: DesktopVendor; prompt?: string }): Promise<'sent' | 'busy' | void>
  /** 自带的浏览器，嵌在窗口里显示。只能打开有 site 的那几个网站。旧版没有 */
  browser?: {
    /** 把它的网页放在窗口的这个位置，挪动和改大小也用它。网页盖在界面上面，上面有弹窗时要先 hide */
    show(input: { vendor: DesktopVendor; at: { x: number; y: number; width: number; height: number } }): Promise<void>
    /** 收回后台。正在做的事不受影响 */
    hide(): Promise<void>
    /** 没打开过是 null */
    state(input: { vendor: DesktopVendor }): Promise<SiteState | null>
    /** stop：叫停正在操作的守护 Agent */
    act(input: { vendor: DesktopVendor; action: 'back' | 'reload' | 'stop' }): Promise<void>
    /** 清掉它的登录信息。先在系统弹窗里问一句 */
    signOut(input: { vendor: DesktopVendor }): Promise<void>
    /** state 有变化时通知，返回取消订阅的函数 */
    onChange(fn: () => void): () => void
  }
  /** 窗口外观跟着网页里选的走。有这个方法的 Mac 版窗口带系统毛玻璃，网页的底色要半透明；旧版没有 */
  setTheme?(theme: Theme): Promise<void>
  /** 新版本的情况。0.8.0 和更早的版本没有这几个方法，不会自己更新 */
  update?(): Promise<DesktopUpdate>
  /** 重启并装上已经下载好的新版本；装不了的，打开下载页 */
  installUpdate?(): Promise<void>
  /** 新版本的情况有变化时通知，返回取消订阅的函数 */
  onUpdate?(fn: () => void): () => void
}

/** 自带的浏览器里一个网站的样子 */
export interface SiteState {
  /** 现在在哪个网站。登录时会跳去别的网站，要让主人看得到 */
  host: string
  canGoBack: boolean
  loading: boolean
  /** 网站没响应：正在重试，或试了几次都不行 */
  trouble?: 'retrying' | 'down'
  /** 守护 Agent 正在做的这一步 */
  step?: string
  /** 守护 Agent 上一次的结果 */
  result?: { ok: boolean; text: string }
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
