import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isBridge, isGateway, taskEnded, VENDORS, type ConversationSummary, type Member, type StoredMessage, type Vendor } from '@agent-im/protocol'
import { displayOrder, type ChatClient, type Outgoing } from '../lib/client.ts'
import { convTitle, fmtDivider, ownerOf, systemLine, useClientState } from '../lib/view.ts'
import { Avatar, BotTag } from './Avatar.tsx'
import { CardView, TaskTrace } from './Cards.tsx'
import { ChatInfo } from './ChatInfo.tsx'
import { Composer } from './Composer.tsx'
import { MessageStatus, OwnerOnlyNote } from './Delivery.tsx'
import type { Pick } from './Dialogs.tsx'
import { MeetingBar } from './Meeting.tsx'
import { Attachment, CopyButton, RichText } from './MessageBody.tsx'
import { SiteNotice, SitePanel, useSite, type Side } from './SitePanel.tsx'
import { Icon, type Point } from './ui.tsx'

function agentPresence(agent: Member) {
  if (agent.online) return '在线'
  if (isBridge(agent.vendor)) return '离线，在电脑上的 WhatsAgent 里启用后自动补收'
  if (isGateway(agent.vendor)) return '离线，Gateway 重连后自动补收'
  if (VENDORS[agent.vendor as Vendor]?.wake === 'none') return agent.wakeReady ? '离线，发消息后守护 Agent 会去提醒' : '离线，需要手动唤醒'
  if (agent.wakeReady === false) return '离线，尚未设置唤醒方式'
  return '离线，发消息后会尝试唤醒'
}

type OnProfile = (m: Member, at: Point, mention?: () => void) => void

export function Chat({ client, conv, draft, pinned, onBack, onDraft, onPin, onProfile, onSettings, onNewGroup, onLive, openWeb, onWebOpened }: {
  client: ChatClient
  conv: ConversationSummary
  draft: string
  pinned: boolean
  onBack: () => void
  onDraft: (text: string) => void
  onPin: () => void
  onProfile: OnProfile
  onSettings: (id: string) => void
  onNewGroup: (p: Pick) => void
  /** 去看这个群的现场 */
  onLive: () => void
  /** 打开右侧的网页，打开后回一声 */
  openWeb: boolean
  onWebOpened: () => void
}) {
  const state = useClientState(client)
  const me = client.me.id
  const all = state.messages[conv.id]
  const messages = useMemo(() => all && displayOrder(all), [all])
  const [side, setSide] = useState<Side>()
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const mentionRef = useRef<((m: Member) => void) | null>(null)
  const stick = useRef(true)
  const lastTop = useRef(0)
  // 往上翻看历史时记下离开底部那一刻的最后一条，之后的就是新消息
  const [leftAt, setLeftAt] = useState<number | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [noMore, setNoMore] = useState(false)
  // 打开会话时的已读位置，用来画「以下为新消息」
  const [readAt] = useState(() => (client.unread(conv) ? conv.readSeq : 0))

  // 真的在看才算已读：窗口放在一边开着时，手机上仍要显示未读
  useLayoutEffect(() => {
    const read = () => { if (document.hasFocus()) client.markRead(conv.id) }
    read()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [client, conv.id, conv.lastSeq])

  // 状态像 iMessage 的"已送达"一样只跟着最新一条消息走（正在发送的那条最新时，已发出的都不显示）
  const latestSeq = state.outgoing[conv.id]?.length ? -1 : messages?.findLast((m) => !m.system && !m.card)?.seq
  // 只有一个 Bot 在干活、下面已经有它的进度卡片时，不再重复写「正在处理」
  const working = messages?.some((m) => m.card?.type === 'task' && !taskEnded(m.card) && m.seq > (latestSeq ?? 0))
  const firstNew = readAt ? messages?.find((m) => m.seq > readAt && !m.system && m.senderId !== me)?.seq : undefined

  // 自己刚点发送：滚到底，看到"发送中"的那条
  const outgoing = state.outgoing[conv.id]
  const outCount = useRef(0)
  if ((outgoing?.length ?? 0) > outCount.current) stick.current = true
  outCount.current = outgoing?.length ?? 0

  function toBottom() {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }
  useLayoutEffect(() => {
    if (stick.current) toBottom()
  }, [messages, outgoing])
  // 图片加载完、输入框变高、窗口缩放都会改变高度，停在底部时要跟着滚
  useEffect(() => {
    const observer = new ResizeObserver(() => { if (stick.current) toBottom() })
    observer.observe(scroller.current!)
    observer.observe(content.current!)
    return () => observer.disconnect()
  }, [])

  async function onScroll() {
    const el = scroller.current!
    // 内容变高也会触发滚动事件，只有真的往上滚才算离开底部
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) stick.current = true
    else if (el.scrollTop < lastTop.current) stick.current = false
    lastTop.current = el.scrollTop
    if (stick.current) setLeftAt(null)
    else setLeftAt((v) => v ?? all?.at(-1)?.seq ?? 0)
    if (el.scrollTop < 40 && !loadingOlder && !noMore && messages?.length) {
      setLoadingOlder(true)
      const before = el.scrollHeight
      const n = await client.loadOlder(conv.id).catch(() => 0)
      if (n === 0) setNoMore(true)
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight - before + el.scrollTop
        setLoadingOlder(false)
      })
    }
  }

  const other = conv.kind === 'direct' ? conv.members.find((m) => m.id !== me) : undefined
  const agents = conv.members.filter((m) => m.kind === 'agent')
  const site = useSite(state.agents.find((a) => a.id === other?.id))
  // 从守护 Agent 的设置里点了「登录」过来的
  useEffect(() => {
    if (!openWeb) return
    setSide('web')
    onWebOpened()
  }, [openWeb])
  let subtitle = ''
  let machine: string | undefined
  let online: boolean | undefined
  if (conv.meeting) {
    subtitle = `${agents.length} 个 Agent 参会，${agents.filter((a) => a.online).length} 个在线`
  } else if (conv.kind === 'group') {
    subtitle = `${conv.members.length} 位成员${agents.length ? ` · ${agents.length} 个 Bot，${agents.filter((a) => a.online).length} 个在线` : ''}`
  } else if (other?.kind === 'agent') {
    const bot = state.agents.find((a) => a.id === other.id)
    online = bot?.online ?? other.online ?? false
    machine = bot?.machine
    subtitle = agentPresence({ ...other, online, wakeReady: bot?.wakeConfigured ?? other.wakeReady })
  }
  const fresh = leftAt == null ? 0 : messages?.filter((m) => m.seq > leftAt && !m.system).length ?? 0
  const profile = (m: Member, at: Point) =>
    onProfile(m, at, conv.kind !== 'direct' && m.id !== me ? () => mentionRef.current?.(m) : undefined)

  return (
    <div className="chat">
      <header className="chat-head">
        <button type="button" className="icon-btn chat-back" aria-label="返回会话列表" onClick={onBack}><Icon name="back" size={24} /></button>
        {other && <Avatar name={other.name} id={other.id} kind={other.kind} avatar={other.avatar} vendor={other.vendor} size={28} />}
        <div className="chat-title">
          <div className="chat-name">
            <span>{convTitle(conv, me)}</span>
            {other?.kind === 'agent' && <BotTag name={other.name} vendor={other.vendor} machine={machine} />}
          </div>
          {subtitle && <div className="chat-sub">{online !== undefined && <i className={online ? 'dot on' : 'dot'} />}{subtitle}</div>}
        </div>
        {conv.kind !== 'direct' && agents.length > 0 && !conv.meeting?.endedAt && (
          <button className="room-switch" title="看看大家在做什么" onClick={onLive}><Icon name="room" size={17} />现场</button>
        )}
        {!other && (
          <button className="faces" aria-label="查看成员" title="查看成员" onClick={() => setSide(side ? undefined : 'info')}>
            {conv.members.slice(0, 5).map((m) => <Avatar key={m.id} name={m.name} id={m.id} kind={m.kind} avatar={m.avatar} vendor={m.vendor} size={24} />)}
          </button>
        )}
        <button className={side ? 'icon-btn side-btn on' : 'icon-btn side-btn'} title={site?.working ? '守护 Agent 正在看它的网页' : site ? '侧边栏' : '聊天详情'} aria-label={site ? '侧边栏' : '聊天详情'} aria-expanded={!!side}
          onClick={() => setSide(side ? undefined : site?.working ? 'web' : 'info')}>
          <Icon name="panel" size={19} />
          {site?.working && !side && <i className="side-dot" />}
        </button>
      </header>
      <div className="chat-body">
        <div className="chat-main">
          {conv.meeting && <MeetingBar client={client} meeting={conv.meeting} conversationId={conv.id} waiting={!agents.length} />}
          {site && side !== 'web' && <SiteNotice site={site} onOpen={() => setSide('web')} />}
          <div className="messages" ref={scroller} onScroll={onScroll}>
            <div className="column" ref={content}>
              {(loadingOlder || !messages?.length) && <div className="older">加载中…</div>}
              {noMore && messages && messages.length > 0 && <div className="older">没有更早的消息了</div>}
              {messages?.map((m, i) => (
                <MessageRow key={m.body?.task?.seq ?? m.seq} m={m} prev={messages[i - 1]} conv={conv} client={client}
                  showStatus={m.seq === latestSeq && !(working && m.deliveries?.length === 1 && m.deliveries[0]!.status === 'delivered')} firstNew={m.seq === firstNew} onProfile={profile} />
              ))}
              {outgoing?.map((o) => <OutgoingRow key={o.id} o={o} />)}
            </div>
          </div>
          {leftAt != null && (
            <div className="to-bottom">
              <button aria-label={fresh ? `${fresh} 条新消息，回到底部` : '回到底部'}
                onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}>
                <Icon name="down" size={16} />{fresh > 0 && `${fresh} 条新消息`}
              </button>
            </div>
          )}
          {conv.meeting?.endedAt ? <div className="meeting-over">会议已结束，不能再发言</div> : <Composer client={client} conv={conv} draft={draft} onDraft={onDraft} mentionRef={mentionRef} onSent={() => (stick.current = true)} />}
        </div>
        {side === 'web' && site && <SitePanel site={site} onSide={setSide} onClose={() => setSide(undefined)} />}
        {side === 'info' && (
          <ChatInfo client={client} conv={conv} pinned={pinned} onPin={onPin} onClose={() => setSide(undefined)} {...(site ? { onSide: setSide } : {})}
            onProfile={profile} onSettings={onSettings} onNewGroup={onNewGroup} />
        )}
      </div>
    </div>
  )
}

/** 排在哪个时间点。回答待在任务开始的位置，时间分隔线也按那时算 */
const placedAt = (m: StoredMessage) => m.body?.task?.startedAt ?? m.createdAt

function MessageRow({ m, prev, conv, client, showStatus, firstNew, onProfile }: {
  m: StoredMessage
  prev?: StoredMessage
  conv: ConversationSummary
  client: ChatClient
  showStatus: boolean
  firstNew: boolean
  onProfile: OnProfile
}) {
  const { me } = client
  const { body } = m
  // 间隔超过 5 分钟才标一次时间，精确时间悬停可见
  const gap = !prev || placedAt(m) - placedAt(prev) > 5 * 60_000
  const dividers = (
    <>
      {gap && <div className="divider">{fmtDivider(placedAt(m))}</div>}
      {firstNew && <div className="new-line"><span>以下为新消息</span></div>}
    </>
  )
  if (m.system) {
    return (
      <>
        {dividers}
        <div className={m.system.type === 'bot_round_limit' ? 'sys warn' : 'sys'}>{systemLine(m, conv, me.id)}</div>
      </>
    )
  }
  const mine = m.senderId === me.id
  const agent = m.senderKind === 'agent'
  const sender = conv.members.find((x) => x.id === m.senderId)
  const grouped = !gap && !firstNew && !!prev && !prev.system && prev.senderId === m.senderId
  const followUp = conv.notifyMode === 'mention' && conv.members.find((x) => x.id === m.followUpTo)
  const name = sender?.name ?? (agent ? '已离开的 Agent' : '已离开的成员')
  const avatar = <Avatar name={name} id={m.senderId} kind={agent ? 'agent' : 'human'} avatar={sender?.avatar} vendor={sender?.vendor} size={32} />

  return (
    <>
      {dividers}
      <div className={`msg ${mine ? 'mine' : ''} ${grouped ? 'grouped' : ''}`}>
        {!mine && <div className="msg-avatar">
          {!grouped && (sender ? (
            <button aria-label={`查看 ${name} 的名片`} onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              onProfile(sender, { x: r.right + 8, y: r.top })
            }}>{avatar}</button>
          ) : avatar)}
        </div>}
        <div className="msg-main">
          {!mine && conv.kind !== 'direct' && !grouped && (
            <div className="msg-name">
              {name}
              {agent && <BotTag name={name} vendor={sender?.vendor} owner={ownerOf(sender, me.id)} machine={client.getState().agents.find((a) => a.id === m.senderId)?.machine} />}
            </div>
          )}
          <div className="msg-line">
            {m.card ? <CardView m={m} sender={sender} client={client} /> : (
              <div className="bubble" title={new Date(m.createdAt).toLocaleString('zh-CN')}>
                {body?.attachments?.map((a) => <Attachment key={a.id} a={a} conv={conv} client={client} />)}
                {body?.text && <RichText text={body.text} members={conv.members} meId={me.id} />}
                {body?.task && <TaskTrace task={body.task} />}
              </div>
            )}
            {body?.text && <div className="msg-tools"><CopyButton text={body.text} /></div>}
          </div>
          {followUp && <div className="status">接着对 {followUp.name} 说</div>}
          <OwnerOnlyNote client={client} m={m} conv={conv} />
          {showStatus && (mine || !!m.deliveries?.length || m.agentsNotNotified === 'bot_limit') && (
            <MessageStatus m={m} conv={conv} />
          )}
        </div>
      </div>
    </>
  )
}

/** 正在发送、服务器还没确认的消息（点发送就出现） */
function OutgoingRow({ o }: { o: Outgoing }) {
  const failed = o.stage === 'failed'
  return (
    <div className="msg mine outgoing">
      <div className="msg-main">
        <div className="msg-line">
          <div className="bubble">
            {o.fileNames.map((n) => <div key={n} className="muted file-line"><Icon name="file" size={14} />{n}</div>)}
            {o.text && <div className="text">{o.text}</div>}
          </div>
        </div>
        <div className={failed ? 'status bad' : 'status'} role={failed ? 'alert' : undefined}>
          {failed ? <Icon name="alert" size={14} /> : <span className="spinner tiny" />}
          {failed ? `发送失败：${o.detail}（原文已放回输入框）` : o.stage === 'uploading' ? `正在上传 ${o.detail ?? ''}` : '发送中…'}
        </div>
      </div>
    </div>
  )
}
