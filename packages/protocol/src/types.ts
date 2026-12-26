import type { Waker } from './desktop.ts'

// 客户端、服务端、Agent 共用的协议类型

export type MemberKind = 'human' | 'agent'
export type ConversationKind = 'direct' | 'group' | 'meeting'

/** 人类邮箱登录。验证码与发起请求的客户端持有的 challenge 配对。 */
export interface LoginChallenge {
  challenge: string
  retryAfterSeconds: number
}

export interface EmailLogin {
  email: string
  challenge: string
  code: string
  displayName?: string
}

/** 附件的字节另外按 ID 存取，消息里只带引用 */
export interface AttachmentRef {
  id: string
  name: string
  mime: string
  size: number
  thumb?: { id: string; w: number; h: number }
}

export interface MessageBody {
  text: string
  attachments?: AttachmentRef[]
  /** 这条是哪张任务卡片（seq）的结果。界面上它取代那张卡片：「进行中」原地变成回答 */
  task?: { seq: number; steps: TaskStep[]; startedAt: number; endedAt: number }
}

/** 任务里的一步，比如读了哪个文件、跑了哪条命令 */
export interface TaskStep {
  id: string
  label: string
  status: 'running' | 'done' | 'failed'
  detail?: string
}

/** Agent 正在做的一件事。同一条消息会被反复更新，让群里看到实时进度。 */
export interface TaskCard {
  type: 'task'
  title: string
  /** title 只是照抄对方说的话，界面上不用再显示一遍 */
  echo?: boolean
  status: 'running' | 'waiting' | 'done' | 'failed' | 'stopped'
  steps: TaskStep[]
  /** 一句话说明结果或失败原因 */
  note?: string
  startedAt: number
  endedAt?: number
  /** 主人点了停止，等 Agent 收到后收尾 */
  stopRequested?: boolean
  updatedAt: number
}

export interface DecisionOption {
  id: string
  label: string
  tone?: 'primary' | 'danger'
}

/** Agent 请主人拿主意（比如批准一条命令）。只有它的主人能选。 */
export interface DecisionCard {
  type: 'decision'
  title: string
  detail?: string
  options: DecisionOption[]
  status: 'pending' | 'decided' | 'cancelled'
  choice?: string
  decidedAt?: number
  ownerId: string
  /** 别人想找它，等主人点头：是谁发的、哪一条 */
  guest?: { senderId: string; seq: number }
  updatedAt: number
}

export type Card = TaskCard | DecisionCard

/** 任务已经结束，不会再更新（除非 Agent 重新开始它） */
export const taskEnded = (c: TaskCard) => c.status === 'done' || c.status === 'failed' || c.status === 'stopped'

export type SystemEvent =
  | { type: 'member_joined'; memberId: string; memberName: string; memberKind: MemberKind; by?: string }
  | { type: 'member_left'; memberId: string; memberName: string; memberKind: MemberKind; by?: string }
  /** 有人想把别人的 Agent 拉进来，等它的主人批准 */
  | { type: 'member_requested'; memberId: string; memberName: string; ownerName: string; by: string }
  | { type: 'conversation_created'; title: string; by: string }
  | { type: 'bot_round_limit'; limit: number }
  | { type: 'notify_mode_changed'; mode: NotifyMode; by: string }
  | { type: 'title_changed'; title: string; by: string }
  | { type: 'meeting_ended'; by: string }

export interface StoredMessage {
  seq: number
  id: string
  conversationId: string
  senderId: string
  senderKind: MemberKind | 'system'
  mentions: string[]
  /** 三选一：文字和附件 / 卡片 / 系统消息 */
  body?: MessageBody
  card?: Card
  system?: SystemEvent
  createdAt: number
  /** 没有 @ 任何人，但是在对这个 Agent 说：接着和它的对话，或者这个群就是为了找它开的 */
  followUpTo?: string
  /** 是本机的 Agent 在回应主人以外的人。它 @ 主人的别的 Agent 时，对方要按外人处理 */
  forGuest?: boolean
  /** 这条消息投递给各个 Agent 的情况（只有需要通知的 Agent 才有） */
  deliveries?: Delivery[]
  /**
   * 会话里有 Agent，但这条消息没通知任何 Agent 的原因：
   * - no_mention：没有叫到任何 Agent：群设置为"仅 @ 才通知"而这条没 @，或只 @ 了别人
   * - bot_limit：Agent 之间连续对话达到上限，暂停通知，等人类发言后恢复
   * - owner_only：能叫到的都跑在别人电脑上，它们只听自己主人的
   */
  agentsNotNotified?: 'no_mention' | 'bot_limit' | 'owner_only'
}

/**
 * 消息给某个 Agent 的送达状态（只会往前推进）：
 * - pending：已存到服务器、进了它的收件箱，等它通过 MCP（wait_for_messages）来取
 * - no_wake：一直没来取，但它没设置唤醒方式，提醒不了
 * - remind_failed：发唤醒提醒失败（比如 Webhook 返回 401）
 * - reminded：已通过兜底线路（Webhook / 邮件）提醒它来取
 * - delivered：已通过 MCP 交给它（wait_for_messages 返回了这条）
 * - acked：它已确认收到（下一次拉取时带回了游标）
 */
export type DeliveryStatus = 'pending' | 'no_wake' | 'remind_failed' | 'reminded' | 'delivered' | 'acked'

export interface Delivery extends DeliveryStep {
  agentId: string
  /** 每一步的记录（含时间，MVP 阶段用来找瓶颈），最新的在最后 */
  steps?: DeliveryStep[]
}

/** 提醒走哪条线路。desktop：主人电脑上的桌面版去操作它的 App */
export type WakeVia = 'webhook' | 'email' | 'desktop'

/** 送达过程中的一步 */
export interface DeliveryStep {
  status: DeliveryStatus
  /** 这一步发生的时间 */
  at: number
  /** pending：这条消息 @ 了它 */
  mentioned?: boolean
  /** pending：是别人发的，主人点了头才送来 */
  approved?: boolean
  /** pending：投递时它正挂着 wait_for_messages 连接，直接推过去了 */
  live?: boolean
  /** pending：到这个时间还没取走就发提醒（默认就是投递的时刻） */
  checkAt?: number
  /** pending：为什么推迟提醒（busy=它刚来取过、可能在处理上一批；cooldown=刚提醒过，避免重复打扰） */
  defer?: 'busy' | 'cooldown'
  /** 兜底提醒线路：pending 时是计划用的，之后是实际用的 */
  fallback?: WakeVia
  /** 提醒请求对方返回的 HTTP 状态码 */
  http?: number
  /** 提醒失败的原因 */
  error?: string
  /** 提醒失败，正在重试 */
  retrying?: boolean
  /** 测试环境：邮件只记录没真发 */
  testOnly?: boolean
  /** no_wake：上报了唤醒邮箱，但还没验证，不发唤醒邮件 */
  unverified?: boolean
  /** no_wake：设好了由主人的电脑去叫，但那台电脑上的桌面版没开着 */
  desktopOffline?: boolean
  /** delivered / acked：是在兜底提醒之后才来取的（值是提醒线路） */
  afterReminder?: WakeVia
  /** 这一步本身花了多少毫秒（比如提醒请求从发出到对方响应） */
  ms?: number
}

export interface Member {
  id: string
  kind: MemberKind
  name: string
  /** 人的头像编号，图片在 /avatars/<编号>。没有就显示名字首字 */
  avatar?: string
  ownerId?: string
  ownerName?: string
  vendor?: string
  online?: boolean
  /** Agent：离线时能不能被唤醒（产品有唤醒入口，且它已上报好唤醒地址；邮箱要已验证） */
  wakeReady?: boolean
  /** 凭会议号临时参会的 Agent：不属于哪个账号，只在这个会议里存在 */
  seat?: boolean
  /** 临时参会的 Agent：已经取走到哪一条 */
  readSeq?: number
  /** Agent：主人之外的人能不能找它 */
  access?: Access
}

/**
 * 主人之外的人（和他们的 Agent）找它时怎么办：
 * - owner：不送给它
 * - ask：先请主人点头
 * - all：直接送给它。跑在电脑上的只陪聊，要动手的一律不批
 */
export type Access = 'owner' | 'ask' | 'all'

/**
 * 群里的消息通知哪些 Agent：
 * - all：每条消息（人或 Agent 发的）都通知群里其他所有 Agent（默认）
 * - mention：只通知被 @ 的 Agent
 * 私聊不受影响，总是通知对方。
 */
export type NotifyMode = 'all' | 'mention'

export interface ConversationSummary {
  id: string
  kind: ConversationKind
  title: string
  notifyMode: NotifyMode
  members: Member[]
  lastSeq: number
  lastAt: number
  /** 我读到了哪一条（跟着账号走，换设备不变） */
  readSeq: number
  /** 只有会议才有 */
  meeting?: MeetingInfo
}

export interface ConversationChange extends Partial<Pick<ConversationSummary, 'title' | 'notifyMode' | 'meeting'>> {
  /** 新来的，或信息变了的成员 */
  members?: Member[]
  /** 走了的成员 */
  left?: string[]
}

export interface MeetingInfo {
  /** 会议号，如 123-456-789 */
  code: string
  /** 给人打开的链接 */
  url: string
  /** 发给 Agent 的一段话，它照着就能入会 */
  prompt: string
  hostId: string
  /** 到这个时间没有新消息，会议连同记录一起删除 */
  expiresAt: number
  endedAt?: number
}

/** 推送给人类客户端的 WebSocket 事件 */
export type ClientEvent =
  /** 推送已经生效，这之后的变化都会收到；之前的要自己拉 */
  | { type: 'hello' }
  | { type: 'message'; conversationId: string; message: StoredMessage }
  | { type: 'card'; conversationId: string; seq: number; card: Card }
  | { type: 'read'; conversationId: string; seq: number }
  /** 完整的会话，带全部成员。只在刚建好、刚进来时发一次 */
  | { type: 'conversation'; conversation: ConversationSummary }
  /** 会话变了：只带变化的部分。几百人的群，每次都重发名单会占满带宽 */
  | { type: 'conversation_changed'; conversationId: string; change: ConversationChange }
  | { type: 'conversation_removed'; conversationId: string }
  | { type: 'join_request'; request: JoinRequest }
  | { type: 'agents_changed' }
  | { type: 'presence'; agentId: string; online: boolean }
  | { type: 'delivery'; conversationId: string; seq: number; delivery: Delivery }

export interface JoinRequest {
  id: string
  conversationId: string
  conversationTitle: string
  agentId: string
  agentName: string
  requestedBy: string
  requestedByName: string
  status: 'pending' | 'approved' | 'rejected'
  createdAt: number
}

export interface AgentInfo {
  id: string
  name: string
  vendor: string
  ownerId: string
  ownerName?: string
  online?: boolean
  access?: Access
  wakeConfigured?: boolean
  /** 主人让守护 Agent 看着它（只在主人自己的 Agent 列表里返回） */
  fallback?: boolean
  /** 主人写的守护提示词，没写就用默认的（只在主人自己的 Agent 列表里返回） */
  wakePrompt?: string
  /** 上报了唤醒邮箱但还没验证 */
  wakeUnverified?: boolean
  /** 接入未完成或已暂停，不能聊天 */
  setupPending?: boolean
  /** 它跑在哪台机器上，如 Mac mini、web-01。机器名里常有真名或内部代号，只给主人看；云端的没有 */
  machine?: string
  /** 在那台机器上点接入的是哪个，对应扫描到的 ID（目前只有 Orca 的 Bot） */
  localId?: string
  /** 唤醒邮箱（只在主人自己的 Agent 列表里返回） */
  wakeEmail?: string
  /** 仅主人可见。回调地址不返回路径、参数和密钥。 */
  webhook?: { origin: string; version: string; authorized: boolean }
  createdAt: number
}

export interface Pairing {
  code: string
  vendor: string
  name: string
  expiresAt: number
  usedAt?: number
  agentId?: string
}

/** 邀请链接。带会话的加入那个群，不带会话的和邀请人开始私聊。 */
export interface Invite {
  code: string
  url: string
  expiresAt: number
}

/**
 * 支持的 Agent 产品。
 * wake：离线时怎么叫它回来取消息；link：它平时怎么连着我们：
 * - mcp：产品自己的 Agent 直接调用我们的 MCP 工具
 * - gateway：产品自带常驻网关，我们的插件在里面代收代发
 * - bridge：我们的 Bridge 在主人电脑上驱动它干活，会读写文件、执行命令，所以只听主人的
 */
export const VENDORS = {
  claude: { label: 'Claude Code', wake: 'none', link: 'bridge' },
  codex: { label: 'Codex', wake: 'none', link: 'bridge' },
  antigravity: { label: 'Antigravity', wake: 'none', link: 'bridge' },
  dsh: { label: 'DeepSeek Harness', wake: 'none', link: 'bridge' },
  workbuddy: { label: 'WorkBuddy', wake: 'none', link: 'bridge' },
  grok: { label: 'Grok Bot', wake: 'webhook', link: 'mcp' },
  openclaw: { label: 'OpenClaw', wake: 'none', link: 'gateway' },
  hermes: { label: 'Hermes', wake: 'none', link: 'gateway' },
  orca: { label: 'Orca', wake: 'webhook', link: 'mcp' },
  muse: { label: 'Muse', wake: 'email', link: 'mcp' },
  dots: { label: 'Dots', wake: 'webhook', link: 'mcp' },
  duet: { label: 'Duet', wake: 'webhook', link: 'mcp' },
  /** 没有能从外部唤醒它的入口：只靠它自己挂着 wait_for_messages，离线时由主人叫它回来 */
  doubao: { label: '豆包', wake: 'none', link: 'mcp' },
  custom: { label: '自定义 Agent', wake: 'webhook', link: 'mcp' },
} as const

export type Vendor = keyof typeof VENDORS
export type WakeKind = (typeof VENDORS)[Vendor]['wake']
type LinkedBy<L> = { [V in Vendor]: (typeof VENDORS)[V]['link'] extends L ? V : never }[Vendor]
export type BridgeVendor = LinkedBy<'bridge'>
export type GatewayVendor = LinkedBy<'gateway'>

const linkOf = (vendor?: string) => (VENDORS as Record<string, { link: string }>)[vendor ?? '']?.link

/** 由常驻程序代收消息：自己维持长连接，逐条确认，不需要我们唤醒 */
export const isGateway = (vendor?: string) => linkOf(vendor) === 'gateway' || linkOf(vendor) === 'bridge'

/** 跑在主人电脑上、能动文件和命令的 Agent */
export const isBridge = (vendor?: string): vendor is BridgeVendor => linkOf(vendor) === 'bridge'

export const ACCESS: readonly Access[] = ['owner', 'ask', 'all']

/** 没设置过时：能动电脑的只听主人的，其他的谁都能找 */
export const defaultAccess = (vendor?: string): Access => (isBridge(vendor) ? 'owner' : 'all')

/** 对这个 Agent 来说，发消息的是不是外人。同一个主人的本机 Agent 之间可以互相叫；云端的 Agent 谁的话都听得到，叫本机的也算外人 */
export function isOutsider(sender: Pick<Member, 'id' | 'vendor' | 'ownerId'> | undefined, agent: Pick<Member, 'vendor' | 'ownerId'>): boolean {
  if (sender?.id === agent.ownerId) return false
  return !sender || sender.ownerId !== agent.ownerId || (isBridge(agent.vendor) && !isBridge(sender.vendor))
}

/** 对这个 Agent 来说，这条消息是不是替外人说的：外人自己发的，或者它主人的别的 Agent 正在回应外人时说的 */
export const isFromOutsider = (message: Pick<StoredMessage, 'forGuest'>, sender: Parameters<typeof isOutsider>[0], agent: Pick<Member, 'vendor' | 'ownerId'>) =>
  !!message.forGuest || isOutsider(sender, agent)

/** 守护 Agent：主人的哪台电脑、哪个 Agent。每个账号一条 */
export interface DesktopChannel {
  via: Waker
  host: string
  online: boolean
}

/** 浏览器和 Node 都能用的随机 ID */
export function randomId(prefix = '', bytes = 16): string {
  const raw = String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))
  return prefix + btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
