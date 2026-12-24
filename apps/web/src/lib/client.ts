import {
  mentionedIn,
  randomId,
  type Access,
  type AgentInfo,
  type AttachmentRef,
  type ClientEvent,
  type ConversationSummary,
  type Delivery,
  type Invite,
  type JoinRequest,
  type MachineInfo,
  type MachineResult,
  type NotifyMode,
  type StoredMessage,
  type DesktopChannel,
  type Waker,
} from '@agent-im/protocol'
import { Api } from './api.ts'

export interface User {
  id: string
  username: string
  displayName: string
  avatar?: string
}

export interface Session {
  user: User
  email?: string | null
  /** 关联了 Apple 账号。Apple 不给我们看它的账号名 */
  apple?: boolean
  google?: boolean
}

/** 正在发送、服务器还没确认的消息 */
export interface Outgoing {
  id: string
  text: string
  fileNames: string[]
  stage: 'uploading' | 'sending' | 'failed'
  detail?: string
}

export interface State {
  me: User
  conversations: ConversationSummary[]
  /** 每个会话已加载的消息，按序号连续排列 */
  messages: Record<string, StoredMessage[]>
  /** 比已加载的更早、还没结束的卡片：等人决定的、还在做的任务 */
  open: Record<string, StoredMessage[]>
  outgoing: Record<string, Outgoing[]>
  requests: JoinRequest[]
  agents: AgentInfo[]
  /** 我的服务器 */
  machines: MachineInfo[]
  /** 兜底唤醒通道。没设就没有 */
  desktopWake?: DesktopChannel
  connected: boolean
}

const PAGE = 50

export async function loadSession(): Promise<Session> {
  return new Api().get<Session>('/me')
}

export class ChatClient {
  readonly login: Omit<Session, 'user'>
  private api: Api
  private state: State
  private listeners = new Set<() => void>()
  private ws?: WebSocket
  private stopped = false
  private retry = 0
  private refreshing?: Promise<void>
  private stale = false
  private reload = false
  private files = new Map<string, Promise<string>>()

  constructor({ user, ...login }: Session) {
    this.login = login
    this.api = new Api(user.id)
    this.state = { me: user, conversations: [], messages: {}, open: {}, outgoing: {}, requests: [], agents: [], machines: [], connected: false }
  }

  // ---------- 订阅 ----------

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getState = () => this.state
  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    for (const l of this.listeners) l()
  }

  get me() {
    return this.state.me
  }

  // ---------- 连接 ----------

  async start() {
    await this.refresh()
    if (this.stopped) return
    this.connect()
    document.addEventListener('visibilitychange', this.checkSession)
  }

  stop() {
    this.stopped = true
    document.removeEventListener('visibilitychange', this.checkSession)
    this.ws?.close()
  }

  /** 在别的标签页退出或换了账号：回到这一页时马上发现 */
  private checkSession = () => {
    if (document.visibilityState === 'visible') void this.api.get('/me').catch(() => {})
  }

  async logout() {
    this.stop()
    await this.api.post('/auth/logout')
    location.replace('/login')
  }

  private connect() {
    if (this.stopped) return
    const ws = new WebSocket(this.api.wsUrl())
    this.ws = ws
    let ping: ReturnType<typeof setInterval> | undefined
    ws.onopen = () => {
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('ping'), 25_000)
    }
    ws.onmessage = (e) => {
      if (e.data !== 'pong') this.onEvent(JSON.parse(e.data))
    }
    ws.onclose = (event) => {
      clearInterval(ping)
      this.set({ connected: false })
      if (this.stopped) return
      if (event.code === 4001) return location.replace('/app/')
      this.retry++
      setTimeout(() => this.connect(), Math.min(15_000, 500 * 2 ** this.retry))
    }
  }

  private onEvent(ev: ClientEvent) {
    if (this.refreshing) this.stale = true
    switch (ev.type) {
      case 'hello':
        // 连上之前错过的，重新拉一遍。卡片和送达状态没有序号，断过线就要整页重拉
        void this.refresh(this.retry > 0).catch(() => {})
        this.retry = 0
        this.set({ connected: true })
        break
      case 'message': {
        const { conversationId: id, message: m } = ev
        if (!this.state.conversations.some((c) => c.id === id)) return void this.refresh().catch(() => {})
        const last = this.state.messages[id]?.at(-1)?.seq
        // 还没加载过，或中间漏了消息：重拉一页，保证列表是连续的
        if (last === undefined || last + 1 < m.seq) return void this.load(id).catch(() => {})
        this.merge(id, [m])
        break
      }
      case 'card':
        this.patchMessage(ev.conversationId, ev.seq, () => ({ card: ev.card }))
        break
      case 'delivery':
        this.patchMessage(ev.conversationId, ev.seq, (m) => ({
          deliveries: [...(m.deliveries ?? []).filter((d) => d.agentId !== ev.delivery.agentId), ev.delivery],
        }))
        break
      case 'read':
        this.patchConversation(ev.conversationId, (c) => ({ readSeq: Math.max(c.readSeq, ev.seq) }))
        break
      case 'presence': {
        const update = <T extends { id: string; online?: boolean }>(list: T[]) => list.map((x) => (x.id === ev.agentId ? { ...x, online: ev.online } : x))
        this.set({
          agents: update(this.state.agents),
          conversations: this.state.conversations.map((c) => (c.members.some((m) => m.id === ev.agentId) ? { ...c, members: update(c.members) } : c)),
        })
        break
      }
      case 'conversation':
        this.putConversation(ev.conversation)
        if (!this.state.messages[ev.conversation.id]) void this.load(ev.conversation.id).catch(() => {})
        break
      case 'conversation_changed': {
        const { members = [], left = [], ...rest } = ev.change
        this.patchConversation(ev.conversationId, (c) => ({
          ...rest,
          // 信息变了的留在原位，新来的排在最后
          members: [
            ...c.members.flatMap((m) => members.find((x) => x.id === m.id) ?? (left.includes(m.id) ? [] : m)),
            ...members.filter((m) => !c.members.some((x) => x.id === m.id)),
          ],
        }))
        break
      }
      case 'conversation_removed':
        this.forget(ev.conversationId)
        break
      case 'agents_changed':
        void this.refresh().catch(() => {})
        break
      case 'join_request':
        this.set({ requests: [ev.request, ...this.state.requests.filter((r) => r.id !== ev.request.id)] })
        break
    }
  }

  // ---------- 数据 ----------

  /** 重新拉会话、Bot 和入群申请，并补上缺的消息 */
  /** 同一时间只拉一份；拉取途中又有事件到，手里这份可能已经旧了，就再拉一次 */
  refresh(reload = false): Promise<void> {
    this.reload ||= reload
    this.stale = true
    return (this.refreshing ??= this.pull().finally(() => (this.refreshing = undefined)))
  }

  private async pull() {
    while (this.stale) {
      const reload = this.reload
      this.stale = this.reload = false
      const [{ conversations }, { requests }, { agents, machines, desktopWake }] = await Promise.all([
        this.api.get<{ conversations: ConversationSummary[] }>('/conversations'),
        this.api.get<{ requests: JoinRequest[] }>('/join-requests'),
        this.api.get<{ agents: AgentInfo[]; machines: MachineInfo[]; desktopWake?: DesktopChannel }>('/agents'),
      ])
      this.set({ conversations: sorted(conversations), requests, agents, machines, desktopWake })
      const behind = conversations.filter((c) => reload || (this.state.messages[c.id]?.at(-1)?.seq ?? 0) < c.lastSeq)
      for (const c of behind) void this.load(c.id).catch(() => {})
    }
  }

  /** 加载最近一页消息 */
  private async load(id: string) {
    const { messages, open = [] } = await this.api.get<{ messages: StoredMessage[]; open?: StoredMessage[] }>(`/conversations/${id}/messages?limit=${PAGE}`)
    const last = this.state.messages[id]?.at(-1)?.seq ?? 0
    // 和已加载的接不上（离开太久）：只留最新一页，往上翻时再重新加载
    if (messages.length && messages[0]!.seq > last + 1) this.set({ messages: { ...this.state.messages, [id]: [] } })
    this.set({ open: { ...this.state.open, [id]: open } })
    this.merge(id, messages)
  }

  /** 往上翻，返回这次加载了几条 */
  async loadOlder(id: string) {
    const first = this.state.messages[id]?.[0]
    if (!first || first.seq <= 1) return 0
    const { messages } = await this.api.get<{ messages: StoredMessage[] }>(`/conversations/${id}/messages?before=${first.seq}&limit=${PAGE}`)
    this.merge(id, messages)
    return messages.length
  }

  private merge(id: string, incoming: StoredMessage[]) {
    const bySeq = new Map((this.state.messages[id] ?? []).map((m) => [m.seq, m]))
    for (const m of incoming) bySeq.set(m.seq, newer(bySeq.get(m.seq), m))
    const messages = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
    const last = messages.at(-1)
    this.set({
      messages: { ...this.state.messages, [id]: messages },
      conversations: sorted(
        this.state.conversations.map((c) => {
          if (c.id !== id || !last || last.seq < c.lastSeq) return c
          return { ...c, lastSeq: last.seq, lastAt: last.createdAt, readSeq: last.senderId === this.me.id ? last.seq : c.readSeq }
        }),
      ),
    })
  }

  private patchMessage(id: string, seq: number, patch: (m: StoredMessage) => Partial<StoredMessage>) {
    const list = this.state.messages[id]
    const i = list?.findIndex((m) => m.seq === seq) ?? -1
    if (!list || i < 0) {
      const early = this.state.open[id]
      if (early?.some((m) => m.seq === seq)) this.set({ open: { ...this.state.open, [id]: early.map((m) => (m.seq === seq ? newer(m, { ...m, ...patch(m) }) : m)) } })
      return
    }
    this.set({ messages: { ...this.state.messages, [id]: list.with(i, newer(list[i], { ...list[i]!, ...patch(list[i]!) })) } })
  }

  private patchConversation(id: string, patch: (c: ConversationSummary) => Partial<ConversationSummary>) {
    this.set({ conversations: this.state.conversations.map((c) => (c.id === id ? { ...c, ...patch(c) } : c)) })
  }

  private putConversation(conv: ConversationSummary) {
    this.set({ conversations: sorted([...this.state.conversations.filter((c) => c.id !== conv.id), conv]) })
  }

  private forget(id: string) {
    const { [id]: _, ...messages } = this.state.messages
    this.set({ conversations: this.state.conversations.filter((c) => c.id !== id), messages })
  }

  // ---------- 发送 ----------

  async send(conversationId: string, text: string, files: File[] = []) {
    const conv = this.state.conversations.find((c) => c.id === conversationId)
    // 正文里写了 @名字 的成员就是被 @ 的人（私聊里 Agent 默认就会收到）
    const mentions = mentionedIn(text, conv?.members ?? []).filter((id) => id !== this.me.id)
    const id = randomId('m_', 12)

    // 点发送就立刻出现在消息列表里
    const update = (patch?: Partial<Outgoing>) => {
      const list = this.state.outgoing[conversationId] ?? []
      const out = list.find((o) => o.id === id) ?? { id, text, fileNames: files.map((f) => f.name), stage: 'sending' }
      const rest = list.filter((o) => o.id !== id)
      this.set({ outgoing: { ...this.state.outgoing, [conversationId]: patch ? [...rest, { ...out, ...patch }] : rest } })
    }
    try {
      const attachments: AttachmentRef[] = []
      for (const [i, f] of files.entries()) {
        update({ stage: 'uploading', detail: `${i + 1}/${files.length} ${f.name}` })
        attachments.push(await this.upload(conversationId, f))
      }
      update({ stage: 'sending' })
      const { message } = await this.api.post<{ message: StoredMessage }>(`/conversations/${conversationId}/messages`, { id, text, mentions, attachments })
      update()
      this.merge(conversationId, [message])
    } catch (e) {
      // 失败的那条留几秒，让人看到原因（原文会放回输入框）
      update({ stage: 'failed', detail: e instanceof Error ? e.message : String(e) })
      setTimeout(update, 15_000)
      throw e
    }
  }

  private async upload(conversationId: string, file: File): Promise<AttachmentRef> {
    const mime = file.type || 'application/octet-stream'
    const { id } = await this.api.req<{ id: string }>(`/conversations/${conversationId}/attachments`, { method: 'POST', headers: { 'Content-Type': mime }, body: file })
    return { id, name: file.name, mime, size: file.size }
  }

  /** 附件要带身份请求，不能直接写进 src，先下载成 blob 地址 */
  attachmentUrl(conversationId: string, ref: AttachmentRef): Promise<string> {
    let url = this.files.get(ref.id)
    if (!url) {
      url = this.api.get<Blob>(`/conversations/${conversationId}/attachments/${ref.id}`).then((data) => URL.createObjectURL(new Blob([data], { type: ref.mime })))
      url.catch(() => this.files.delete(ref.id))
      this.files.set(ref.id, url)
    }
    return url
  }

  // ---------- 卡片 ----------

  // 改了之后的样子由服务器推回来，和群里其他人看到的一致
  choose = (conversationId: string, seq: number, choice: string) => this.api.post(`/conversations/${conversationId}/messages/${seq}/decision`, { choice })
  stopTask = (conversationId: string, seq: number) => this.api.post(`/conversations/${conversationId}/messages/${seq}/stop`)

  // ---------- 会话管理 ----------

  async createConversation(kind: 'direct' | 'group', members: { id: string; kind: 'human' | 'agent' }[], opts: { title?: string; notifyMode?: NotifyMode } = {}) {
    const r = await this.api.post<{ conversation: ConversationSummary; pending: JoinRequest[] }>('/conversations', { kind, members, ...opts })
    this.putConversation(r.conversation)
    return r
  }

  /** 开会，或凭会议号进别人的会 */
  createMeeting = (title: string) => this.openMeeting('/meetings', { title })
  enterMeeting = (code: string) => this.openMeeting('/meetings/enter', { code })
  private async openMeeting(path: string, body: object) {
    const { conversation } = await this.api.post<{ conversation: ConversationSummary }>(path, body)
    this.putConversation(conversation)
    return conversation.id
  }

  async endMeeting(conversationId: string) {
    await this.api.post(`/meetings/${conversationId}/end`)
  }

  async addMember(conversationId: string, m: { id: string; kind: 'human' | 'agent' }) {
    return this.api.post<{ added?: boolean; request?: JoinRequest }>(`/conversations/${conversationId}/members`, m)
  }

  /** 群通知方式：all = 每条消息都通知所有 Agent；mention = 只通知被 @ 的 */
  async setNotifyMode(conversationId: string, notifyMode: NotifyMode) {
    const r = await this.api.patch<{ conversation: ConversationSummary }>(`/conversations/${conversationId}`, { notifyMode })
    this.putConversation(r.conversation)
  }

  async renameGroup(conversationId: string, title: string) {
    const r = await this.api.patch<{ conversation: ConversationSummary }>(`/conversations/${conversationId}`, { title })
    this.putConversation(r.conversation)
  }

  async removeMember(conversationId: string, memberId: string) {
    await this.api.del(`/conversations/${conversationId}/members/${memberId}`)
  }

  async decide(requestId: string, approve: boolean) {
    await this.api.post(`/join-requests/${requestId}`, { decision: approve ? 'approve' : 'reject' })
    this.set({ requests: this.state.requests.filter((r) => r.id !== requestId) })
  }

  /** 邀请链接：带会话的加入那个群，不带的和我开始私聊 */
  invite(conversationId?: string) {
    return this.api.post<Invite>('/invites', { conversationId })
  }

  // ---------- Bot ----------

  async createPairing(vendor: string, name: string, opts: { wakeEmail?: string; access?: Access; fallback?: boolean } = {}) {
    return this.api.post<{ code: string; prompt: string; skillUrl: string; expiresAt: number }>('/pairings', { vendor, name, ...opts })
  }

  async setWebhookAuthorization(agentId: string, version: string, value: string | null) {
    await this.api.post(`/agents/${agentId}/wake-auth`, value === null ? { clear: true, version } : { authorization: value, version })
    await this.refresh()
  }

  async wakeLog(agentId: string) {
    return (await this.api.get<{ log: { status: string; kind: string; detail: string | null; created_at: number }[] }>(`/agents/${agentId}/wake-log`)).log
  }

  async setOrcaWebhook(agentId: string, url: string | null) {
    await this.api.post(`/agents/${agentId}/orca-webhook`, url === null ? { clear: true } : { url })
    await this.refresh()
  }

  /** 兜底唤醒通道，返回给这台电脑领任务用的令牌。传 null 关闭 */
  async setDesktopWake(input: { via: Waker; host: string } | null) {
    const r = await this.api.post<{ token?: string }>('/desktop-wake', input ?? { clear: true })
    await this.refresh()
    return r.token
  }

  // ---------- 我的服务器 ----------

  /** 在服务器上运行的安装命令，只能用一次 */
  machineCommand = () => this.api.post<{ command: string; expiresAt: number }>('/machines')

  /** 开关服务器上的一个 Agent，那边做完才返回 */
  async operateMachine(id: string, input: { vendor: string; agent: string } | { agentId: string; enabled: boolean }) {
    const { error, ...result } = await this.api.post<MachineResult>(`/machines/${id}/agents`, input)
    await this.refresh()
    if (error) throw new Error(error)
    return result
  }

  async renameMachine(id: string, name: string) {
    await this.api.patch(`/machines/${id}`, { name })
    await this.refresh()
  }

  /** 给一个 Bot 所在的机器改名，那台机器上的 Bot 都跟着变。留空就用机器自己的名字 */
  async renameMachineOf(agentId: string, name: string) {
    await this.api.patch(`/agents/${agentId}/machine`, { name })
    await this.refresh()
  }

  async removeMachine(id: string) {
    await this.api.del(`/machines/${id}`)
    await this.refresh()
  }

  /** 兜底唤醒管不管这个 Bot */
  async setFallback(agentId: string, on: boolean) {
    await this.api.post(`/agents/${agentId}/fallback`, { on })
    await this.refresh()
  }

  /** 兜底唤醒时怎么找到这个 Bot，传空的恢复默认 */
  async setWakePrompt(agentId: string, prompt: string) {
    await this.api.post(`/agents/${agentId}/wake-prompt`, { prompt })
    await this.refresh()
  }

  /** 填写 / 修改邮件唤醒类 Agent 的唤醒邮箱，没验证过就发验证码（也用来重发） */
  async setWakeEmail(agentId: string, email: string) {
    const r = await this.api.post<{ message?: string }>(`/agents/${agentId}/wake-email`, { email })
    await this.refresh()
    return r
  }

  /** 填写唤醒邮箱收到的验证码；通过后接入完成，会自动建立和它的私聊 */
  async confirmWakeEmail(agentId: string, code: string) {
    await this.api.post(`/agents/${agentId}/wake-email/confirm`, { code })
    await this.refresh()
  }

  /**
   * 给只能由人手动填 MCP 的平台（豆包）用：生成接入码后由客户端直接换好令牌，
   * 把连接器要填的地址和请求头交给人，人自己去平台里填。令牌只在这里出现一次。
   */
  async connectManually(vendor: string, name: string, opts: { access?: Access; fallback?: boolean } = {}) {
    const p = await this.createPairing(vendor, name, opts)
    const r = await this.api.post<{ token: string; name: string; mcp_url: string }>('/agent/pair', { code: p.code })
    await this.refresh()
    return { token: r.token, agentName: r.name, mcpUrl: r.mcp_url, skillUrl: p.skillUrl.split('?')[0]! }
  }

  async renameAgent(id: string, name: string) {
    await this.api.patch(`/agents/${id}`, { name })
    await this.refresh()
  }

  /** 主人之外的人能不能找它。blocked 是刚被挡住的那条，改完马上按新设置处理 */
  async setAccess(id: string, access: Access, blocked?: { conversationId: string; seq: number }) {
    await this.api.patch(`/agents/${id}`, { access, ...(blocked ? { blocked } : {}) })
    await this.refresh()
  }

  async revokeAgent(id: string) {
    await this.api.del(`/agents/${id}`)
    await this.refresh()
  }

  // ---------- 人 ----------

  async rename(displayName: string) {
    this.set({ me: (await this.api.patch<{ user: User }>('/me', { displayName })).user })
  }

  async searchUsers(q: string) {
    return (await this.api.get<{ users: User[] }>(`/users/search?q=${encodeURIComponent(q)}`)).users
  }

  async userAgents(userId: string) {
    return (await this.api.get<{ agents: AgentInfo[] }>(`/users/${encodeURIComponent(userId)}/agents`)).agents
  }

  // ---------- 已读 ----------

  /** 已读跟着账号走，另一台设备上的未读数也会一起消掉 */
  markRead(id: string) {
    const conv = this.state.conversations.find((c) => c.id === id)
    if (!conv || conv.readSeq >= conv.lastSeq) return
    this.patchConversation(id, () => ({ readSeq: conv.lastSeq }))
    void this.api.post(`/conversations/${id}/read`, { seq: conv.lastSeq }).catch(() => {})
  }

  unread(c: ConversationSummary): number {
    if (c.readSeq >= c.lastSeq) return 0
    const messages = this.state.messages[c.id]
    if (!messages) return 1
    return displayOrder(messages).filter((m) => m.seq > c.readSeq && m.senderId !== this.me.id && !m.system).length
  }
}

/** 看谁在干活、谁在等批准时用：已加载的消息，加上更早的、还没结束的卡片 */
export function withOpenCards({ messages, open }: Pick<State, 'messages' | 'open'>, id: string) {
  const loaded = messages[id] ?? [], first = loaded[0]?.seq ?? Infinity
  const early = open[id]?.filter((m) => m.seq < first)
  return early?.length ? [...early, ...loaded] : loaded
}

/**
 * 界面上的顺序：回答待在它那张任务卡片的位置，几个 Bot 同时干活时，谁先答完都不会挪动别人。
 * 等的时候有人又说了话，或者它自己先回了句「收到」，就留在后面，免得回答出现在上面没人看到。
 */
export function displayOrder(messages: StoredMessage[]) {
  const cards = new Set(messages.filter((m) => m.card).map((m) => m.seq))
  const spoke = messages.filter((m) => m.senderKind === 'human' || (m.body && !m.body.task))
  const answered = new Set<number>()
  const inPlace = new Map<number, StoredMessage>()
  for (const m of messages) {
    const card = m.body?.task?.seq
    if (card === undefined) continue
    answered.add(card)
    if (cards.has(card) && !spoke.some((x) => x.seq > card && x.seq < m.seq && (x.senderKind === 'human' || x.senderId === m.senderId))) inPlace.set(card, m)
  }
  const moved = new Set(inPlace.values())
  return messages.flatMap((m) => {
    const answer = inPlace.get(m.seq)
    return answer ? [answer] : answered.has(m.seq) || moved.has(m) ? [] : [m]
  })
}

/**
 * 同一条消息会从几处到达（发送响应、实时推送、历史拉取），先后不定。
 * 卡片和送达状态会反复更新，晚到的旧数据不能把新的冲掉。
 */
export function newer(prev: StoredMessage | undefined, next: StoredMessage): StoredMessage {
  if (!prev) return next
  const card = prev.card && next.card && prev.card.updatedAt > next.card.updatedAt ? prev.card : next.card
  const deliveries = new Map<string, Delivery>()
  for (const d of [...(prev.deliveries ?? []), ...(next.deliveries ?? [])]) {
    const steps = (x?: Delivery) => (x ? (x.steps?.length ?? 1) : 0)
    if (steps(d) >= steps(deliveries.get(d.agentId))) deliveries.set(d.agentId, d)
  }
  return { ...next, ...(card ? { card } : {}), ...(deliveries.size ? { deliveries: [...deliveries.values()] } : {}) }
}

function sorted(list: ConversationSummary[]) {
  return [...list].sort((a, b) => b.lastAt - a.lastAt)
}
