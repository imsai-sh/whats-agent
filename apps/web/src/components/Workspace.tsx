import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { REPO, WAKERS, type DesktopChannel, type Member, type MemberKind, type Theme, type Vendor } from '@agent-im/protocol'
import { withOpenCards, type ChatClient, type State } from '../lib/client.ts'
import { APP_NAME, connectLocal, desktop, desktopOutdated, useDesktopUpdate, useLocalAgents, type FoundAgent } from '../lib/desktop.ts'
import { groupRows, listItems, type ListItem } from '../lib/conversationList.ts'
import { isFloor } from '../lib/room.ts'
import { applyTheme, fmtTime, getTheme, ownerOf, preview, useClientState, usePeopleSearch } from '../lib/view.ts'
import { Avatar, BotTag, VENDOR_LABEL } from './Avatar.tsx'
import { Chat } from './Chat.tsx'
import { ContactList, ContactPane, REQUESTS } from './Contacts.tsx'
import { BotSettings } from './BotSettings.tsx'
import { FallbackWake } from './FallbackWake.tsx'
import { FeedbackGroup, useFeedbackGroup } from './FeedbackGroup.tsx'
import { ConnectAgentDialog } from './Connect.tsx'
import { AddFriendDialog, InviteDialog, NewGroupDialog, type Pick } from './Dialogs.tsx'
import { AddMachine } from './Machines.tsx'
import { MeetingHome } from './Meeting.tsx'
import { Boundary } from './Boundary.tsx'
import { NO_PLAN, Start } from './Start.tsx'
import { below, Icon, Logo, MachineTag, MenuItem, Popover, useAsync, useCopy, type IconName, type Point } from './ui.tsx'

/** 3D 部分体积大，点开「现场」才加载 */
const loadLive = () => import('./Live.tsx')
const Live = lazy(loadLive)

type Tab = 'chats' | 'live' | 'meetings' | 'contacts'
/** 手机上每进一层压一条历史，记下打开的是哪一个 */
type Layer = { chat?: string; meeting?: string; contact?: string; live?: string; home?: boolean }
const layer = (): Layer => history.state ?? {}
const tabOf = (l: Layer): Tab => (l.live ? 'live' : l.contact ? 'contacts' : l.meeting ? 'meetings' : 'chats')

/** 从邀请链接进来时，地址里带着要打开的会话。手机上在它前面垫一层列表，返回时回到列表而不是邀请页 */
function openFromLink(client: ChatClient, narrow: boolean): Layer & { addServer?: boolean } {
  const id = location.hash.slice(1)
  if (!id) return layer()
  history.replaceState(null, '', location.pathname)
  // 从官网的下载页来的
  if (id === 'add-server') return { addServer: true }
  const opened: Layer = isMeeting(client, id) ? { meeting: id } : { chat: id }
  if (narrow) history.pushState(opened, '')
  return opened
}

const isMeeting = (client: ChatClient, id: string) => client.getState().conversations.some((c) => c.id === id && c.meeting)

type Popup =
  | { type: 'account' | 'add'; at: Point }
  | { type: 'row'; at: Point; row: ListItem }
  | { type: 'card'; at: Point; member: Member; mention?: () => void }

export function Workspace({ client, onLogout }: { client: ChatClient; onLogout: () => void }) {
  const state = useClientState(client)
  const me = client.me
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 640px)').matches)
  const [start] = useState(() => openFromLink(client, narrow))
  const [tab, setTab] = useState<Tab>(() => tabOf(start))
  const [active, setActive] = useState<string | null>(start.chat ?? null)
  const [meeting, setMeeting] = useState<string | null>(start.meeting ?? null)
  const [contact, setContact] = useState<string | null>(start.contact ?? null)
  const [floor, setFloor] = useState<string | null>(start.live ?? null)
  const [popup, setPopup] = useState<Popup | null>(null)
  /** home：从首页去接入的，接好后回到首页接着写 */
  const [connecting, setConnecting] = useState<{ vendor?: Vendor; home?: boolean } | null>(null)
  const [addingFriend, setAddingFriend] = useState(false)
  /** 邀请进哪个群 */
  const [inviting, setInviting] = useState<string | null>(null)
  const [home, setHome] = useState(!!start.home)
  const [plan, setPlan] = useState(NO_PLAN)
  const [adding, setAdding] = useState(!!start.addServer)
  const [grouping, setGrouping] = useState<Pick[] | null>(null)
  const [settings, setSettings] = useState<string | null>(null)
  const [fallback, setFallback] = useState(false)
  const [feedback, setFeedback] = useState(false)
  const group = useFeedbackGroup(popup?.type === 'account')
  const [query, setQuery] = useState('')
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [pins, togglePin] = useSaved(`agent-im:pins:${me.id}`)
  const localAgents = useLocalAgents(state.agents)
  const search = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const media = matchMedia('(max-width: 640px)')
    const resize = () => setNarrow(media.matches)
    // 手机上每进一层就压一条历史，系统返回键和左上角返回走同一条路
    const back = () => {
      const l = layer()
      setActive(l.chat ?? null)
      setMeeting(l.meeting ?? null)
      setContact(l.contact ?? null)
      setFloor(l.live ?? null)
      setHome(!!l.home)
      if (l.chat || l.meeting || l.contact || l.live || l.home) setTab(tabOf(l))
    }
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || !(e.metaKey || e.ctrlKey)) return
      e.preventDefault()
      search.current?.focus()
    }
    media.addEventListener('change', resize)
    window.addEventListener('popstate', back)
    window.addEventListener('keydown', key)
    return () => {
      media.removeEventListener('change', resize)
      window.removeEventListener('popstate', back)
      window.removeEventListener('keydown', key)
    }
  }, [])

  const { q, users, failed, searching } = usePeopleSearch(client, query)
  const all = useMemo(() => listItems(state, me.id), [state.agents, state.conversations, me.id])
  const found = useMemo(() => (q ? listItems(state, me.id, q, users) : []), [state.agents, state.conversations, me.id, q, users])
  // 消息列表只放聊过的会话和自己的 Bot，没聊过的同群联系人在通讯录里
  const chats = useMemo(
    () => all.filter((r) => (r.conversation || r.bot) && !r.conversation?.meeting).sort((a, b) => Number(pins.has(b.id)) - Number(pins.has(a.id))),
    [all, pins],
  )

  /** 现场左边列的群：有 Bot 的都在，楼里只放得下最近的几个 */
  const rooms = useMemo(() => all.filter((r) => r.conversation && isFloor(r.conversation)), [all])
  const meetings = useMemo(() => all.filter((r) => r.conversation?.meeting), [all])

  useEffect(() => {
    if (state.conversations.some((c) => c.id === active)) return
    // 还没拉过群的，先看看能让 Agent 做什么，不要对着一个空的私聊
    const fresh = !state.conversations.some((c) => c.kind === 'group')
    if (!narrow && fresh) setHome(true)
    setActive(narrow || fresh ? null : chats.find((r) => r.conversation)?.conversation?.id ?? null)
  }, [state.conversations, chats, active, narrow])

  const activeConv = tab === 'chats' && home ? undefined : state.conversations.find((c) => c.id === (tab === 'meetings' ? meeting : active))
  const count = (wanted: boolean) => state.conversations.reduce((n, c) => n + (!!c.meeting === wanted ? client.unread(c) : 0), 0)
  const [unread, meetingUnread] = [count(false), count(true)]
  useEffect(() => {
    const n = unread + meetingUnread
    document.title = n ? `(${n}) ${APP_NAME}` : APP_NAME
  }, [unread, meetingUnread])

  function select(id: string) {
    setQuery('')
    setError('')
    setPopup(null)
    setGrouping(null)
    const inMeeting = isMeeting(client, id)
    setTab(inMeeting ? 'meetings' : 'chats')
    const to: Layer = inMeeting ? { meeting: id } : { chat: id }
    // 从首页建好群后，返回时直接回列表
    if (narrow && layer().home) history.replaceState(to, '')
    else if (narrow && (inMeeting ? meeting : active) !== id) history.pushState(to, '')
    setHome(false)
    if (inMeeting) setMeeting(id)
    else setActive(id)
  }

  function showContact(id: string) {
    if (narrow) history.pushState({ contact: id }, '')
    setContact(id)
  }

  /** 走进现场的某一层 */
  function enterFloor(id: string) {
    // 手机上换楼层不多压历史，返回时直接回到进来的地方
    if (narrow && layer().live) history.replaceState({ live: id } satisfies Layer, '')
    else if (narrow) history.pushState({ live: id } satisfies Layer, '')
    setFloor(id)
    setTab('live')
  }

  /** 回到整栋楼。手机上从聊天进来的，再按返回才回聊天 */
  function leaveFloor() {
    if (layer().live) history.replaceState({}, '')
    setFloor(null)
  }

  function openHome() {
    setQuery('')
    setError('')
    setPopup(null)
    setTab('chats')
    if (narrow && !home) history.pushState({ home: true } satisfies Layer, '')
    setHome(true)
  }

  /** 首页建好了群：把第一句话发进去，没发成就留在输入框里 */
  function startGroup(id: string, text: string, friends: boolean) {
    setPlan(NO_PLAN)
    select(id)
    if (friends) setInviting(id)
    client.send(id, text).catch(() => setDrafts((d) => ({ ...d, [id]: text })))
  }

  function openFallback() {
    setPopup(null)
    setSettings(null)
    setFallback(true)
  }

  function openSettings(id: string) {
    setPopup(null)
    setSettings(id)
  }

  async function open(row: OpenTarget) {
    setPopup(null)
    if (row.bot?.setupPending) return setSettings(row.id)
    if (row.conversation) return select(row.conversation.id)
    if (opening) return
    setOpening(true)
    setError('')
    try {
      const r = await client.createConversation('direct', [{ id: row.id, kind: row.kind === 'agent' || row.bot ? 'agent' : 'human' }])
      select(r.conversation.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : '暂时无法打开会话')
    } finally {
      setOpening(false)
    }
  }

  /** 本机的 Agent 接好了，直接打开和它的私聊 */
  async function openAgent(id: string, note?: string) {
    const stay = connecting?.home
    setConnecting(null)
    if (!stay) await open({ id, bot: client.getState().agents.find((a) => a.id === id) })
    if (note) setError(note)
  }

  async function attach(a: FoundAgent) {
    if (opening) return
    setOpening(true)
    setError('')
    try {
      const r = await connectLocal(client, a)
      if (r) await openAgent(r.agentId, r.note)
    } catch (e) {
      setError(e instanceof Error ? e.message : '接入失败')
    } finally {
      setOpening(false)
    }
  }

  const back = () => {
    const l = layer()
    if (l.chat || l.meeting || l.contact || l.live || l.home) return history.back()
    setHome(false)
    setActive(null)
    setMeeting(null)
    setContact(null)
    setFloor(null)
  }

  const bot = state.agents.find((a) => a.id === settings)
  const inviteTo = state.conversations.find((c) => c.id === inviting)
  const profile = contact && contact !== REQUESTS ? all.find((r) => r.id === contact) : undefined
  const detail = tab === 'live' ? !!floor : tab !== 'contacts' ? !!activeConv || (tab === 'chats' && home) : !!profile || contact === REQUESTS
  const item = (row: ListItem, enter?: (id: string) => void) => (
    <ConvItem key={row.id} row={row} client={client} state={state} pinned={pins.has(row.id)}
      active={!!row.conversation && row.conversation.id === (tab === 'live' ? floor : activeConv?.id) && tab !== 'contacts'}
      draft={row.conversation && row.conversation.id !== activeConv?.id ? drafts[row.conversation.id] : undefined}
      onSettings={() => setSettings(row.id)} onClick={() => (enter && row.conversation ? enter(row.conversation.id) : void open(row))}
      onMenu={(at) => { if (!row.conversation?.meeting) setPopup({ type: 'row', at, row }) }} />
  )

  return (
    <div className={`app ${detail ? 'has-detail' : ''} ${tab === 'live' ? 'on-live' : ''}`}>
      <aside className="sidebar">
        <div className="sidebar-top">
          <span className="brand"><Logo size={19} />{APP_NAME}</span>
          <h1 className="sidebar-title">{{ live: '现场', chats: '消息', meetings: '会议', contacts: '通讯录' }[tab]}</h1>
          <button className="icon-btn" aria-label="新建" title="新建" onClick={(e) => setPopup({ type: 'add', at: below(e.currentTarget) })}>
            <Icon name="plus" />
          </button>
        </div>
        <label className="search">
          <Icon name="search" size={15} />
          <input ref={search} type="search" placeholder="搜索" aria-label="搜索 Bot、联系人或群聊" value={query}
            onChange={(e) => { setQuery(e.target.value); setError('') }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur() }
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && found[0]) void open(found[0])
            }} />
          {!query && <kbd>{/Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>}
        </label>
        <nav className="tabs" aria-label="主导航">
          <TabButton icon="chat" label="消息" on={tab === 'chats'} badge={unread} onClick={() => setTab('chats')} />
          <TabButton icon="tower" label="现场" on={tab === 'live'} badge={0} onNear={() => void loadLive().catch(() => {})} onClick={() => setTab('live')} />
          <TabButton icon="meeting" label="会议" on={tab === 'meetings'} badge={meetingUnread} onClick={() => setTab('meetings')} />
          <TabButton icon="contacts" label="通讯录" on={tab === 'contacts'} badge={state.requests.length} onClick={() => setTab('contacts')} />
        </nav>
        <UpdateNotice />
        {!state.connected && <div className="offline" role="status"><span className="spinner tiny" />连接已断开，正在重连…</div>}
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="conv-list">
          {q ? (
            <>
              {groupRows(found).map((g) => (
                <section key={g.label}>
                  <h2 className="list-label">{g.label}</h2>
                  {g.rows.map((r) => item(r))}
                </section>
              ))}
              {failed && <p className="empty-list">暂时无法搜索新联系人</p>}
              {!found.length && !failed && <p className="empty-list">{searching ? '搜索中…' : '没有找到匹配项'}</p>}
            </>
          ) : tab === 'chats' ? (
            <>
              {chats.map((r) => item(r))}
              {!chats.length && (
                <div className="empty-list">
                  <p>还没有会话</p>
                  <button className="btn small" onClick={openHome}>拉第一个群</button>
                </div>
              )}
            </>
          ) : tab === 'live' ? (
            <>
              {rooms.map((r) => item(r, enterFloor))}
              {!rooms.length && <p className="empty-list">还没有带 Bot 的群</p>}
            </>
          ) : tab === 'meetings' ? (
            <>
              {narrow ? <MeetingHome client={client} onOpen={select} /> : (
                <button className={meeting ? 'contact' : 'contact active'} onClick={() => setMeeting(null)}>
                  <span className="contact-icon"><Icon name="plus" /></span>
                  <span className="contact-name">发起或加入会议</span>
                </button>
              )}
              {[{ label: '进行中', ended: false }, { label: '已结束', ended: true }].map(({ label, ended }) => {
                const rows = meetings.filter((r) => !!r.conversation!.meeting!.endedAt === ended)
                return rows.length > 0 && <section key={label}><h2 className="list-label">{label}</h2>{rows.map((r) => item(r))}</section>
              })}
            </>
          ) : (
            <ContactList client={client} rows={all.filter((r) => !r.conversation?.meeting)} localAgents={localAgents} busy={opening}
              selected={contact} requests={state.requests.length} onSelect={showContact} onAttach={(a) => void attach(a)} onError={setError} />
          )}
        </div>
        <button className="me" aria-label="账号菜单"
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setPopup({ type: 'account', at: { x: r.left, y: r.top - 6 } }) }}>
          <Avatar name={me.displayName} id={me.id} avatar={me.avatar} size={28} />
          <span className="tab-icon"><Icon name="me" size={23} /></span>
          <span className="me-name">{me.displayName}</span>
          <span className="tab-label">我</span>
          <Icon name="gear" size={17} />
        </button>
      </aside>

      <main className="main">
        {tab === 'live' ? (
          <Boundary>
            <Suspense fallback={<div className="room"><span className="spinner room-loading" /></div>}>
              <Live client={client} open={floor} draft={floor ? drafts[floor] ?? '' : ''} onDraft={(id, text) => setDrafts((d) => ({ ...d, [id]: text }))}
                onOpen={enterFloor} onTower={leaveFloor} onBack={back} onChat={select} onNewGroup={() => setGrouping([])} />
            </Suspense>
          </Boundary>
        ) : tab === 'contacts' ? (
          contact === REQUESTS || profile ? (
            <ContactPane key={contact} client={client} row={profile} busy={opening} onBack={back}
              onOpen={(row) => void open(row)} onSettings={openSettings} />
          ) : (
            <div className="placeholder"><Icon name="contacts" size={44} /><p>选择联系人、Bot 或群聊查看资料</p></div>
          )
        ) : activeConv ? (
          <Chat key={activeConv.id} client={client} conv={activeConv} onBack={back}
            draft={drafts[activeConv.id] ?? ''}
            onDraft={(text) => setDrafts((d) => ({ ...d, [activeConv.id]: text }))}
            pinned={pins.has(rowId(activeConv, me.id))} onPin={() => togglePin(rowId(activeConv, me.id))}
            onProfile={(member, at, mention) => setPopup({ type: 'card', member, at, mention })}
            onSettings={openSettings} onNewGroup={(p) => setGrouping([p])} onLive={() => enterFloor(activeConv.id)} />
        ) : tab === 'meetings' ? (
          <div className="placeholder">
            <h1>让大家的 Agent 开个会</h1>
            <p>开会后把邀请发给大家，每个人转给自己的 Agent，它们就会入会，在这里聊给你看。</p>
            {!narrow && <MeetingHome client={client} onOpen={select} />}
          </div>
        ) : (
          <Start client={client} plan={plan} onPlan={setPlan} onBack={back} onStart={startGroup}
            onConnect={(vendor) => setConnecting({ home: true, ...(vendor ? { vendor } : {}) })} />
        )}
      </main>

      {popup?.type === 'add' && (
        <Popover at={popup.at} label="新建" className="menu" onClose={() => setPopup(null)}>
          <MenuItem icon="chat" onClick={openHome}>拉个群做件事</MenuItem>
          <MenuItem icon="bot" onClick={() => { setPopup(null); setConnecting({}) }}>接入新 Bot</MenuItem>
          <MenuItem icon="machine" onClick={() => { setPopup(null); setAdding(true) }}>添加服务器</MenuItem>
          <MenuItem icon="group" onClick={() => { setPopup(null); setGrouping([]) }}>创建群聊</MenuItem>
          <MenuItem icon="addPerson" onClick={() => { setPopup(null); setAddingFriend(true) }}>添加朋友</MenuItem>
        </Popover>
      )}
      {popup?.type === 'account' && (
        <AccountMenu at={popup.at} client={client} connected={state.connected} onClose={() => setPopup(null)} onLogout={onLogout}
          fallback={state.desktopWake} onFallback={openFallback}
          onFeedback={group && (() => { setPopup(null); setFeedback(true) })} />
      )}
      {popup?.type === 'row' && (
        <Popover at={popup.at} label={popup.row.name} className="menu" onClose={() => setPopup(null)}>
          <MenuItem icon="pin" onClick={() => { togglePin(popup.row.id); setPopup(null) }}>{pins.has(popup.row.id) ? '取消置顶' : '置顶'}</MenuItem>
          {popup.row.conversation && client.unread(popup.row.conversation) > 0 && (
            <MenuItem icon="read" onClick={() => { client.markRead(popup.row.conversation!.id); setPopup(null) }}>标为已读</MenuItem>
          )}
          {popup.row.bot && <MenuItem icon="gear" onClick={() => openSettings(popup.row.id)}>Bot 设置</MenuItem>}
        </Popover>
      )}
      {popup?.type === 'card' && (
        <ProfileCard popup={popup} meId={me.id} busy={opening} onClose={() => setPopup(null)}
          onOpen={() => {
            const m = popup.member
            void open(all.find((r) => r.id === m.id) ?? { id: m.id, kind: m.kind })
          }}
          onSettings={() => openSettings(popup.member.id)} />
      )}
      {grouping && <NewGroupDialog client={client} initial={grouping} onClose={() => setGrouping(null)} onCreated={select} />}
      {connecting && <ConnectAgentDialog client={client} initial={connecting.vendor} onClose={() => setConnecting(null)}
        onConnected={(id, note) => void openAgent(id, note)} />}
      {adding && <AddMachine client={client} onClose={() => setAdding(false)} />}
      {addingFriend && <AddFriendDialog client={client} onClose={() => setAddingFriend(false)}
        onOpen={(id) => { setAddingFriend(false); void open(all.find((r) => r.id === id) ?? { id }) }} />}
      {inviteTo && <InviteDialog client={client} conv={inviteTo} onClose={() => setInviting(null)} />}
      {bot && <BotSettings key={bot.id} client={client} agent={bot} onClose={() => setSettings(null)} onFallback={openFallback} />}
      {fallback && <FallbackWake client={client} onClose={() => setFallback(false)} onConnect={() => { setFallback(false); setConnecting({}) }} />}
      {feedback && group && <FeedbackGroup group={group} onClose={() => setFeedback(false)} />}
    </div>
  )
}

/** 桌面版有新版本。正在后台下载时不打扰，能装了才提示 */
function UpdateNotice() {
  const { status, latest } = useDesktopUpdate() ?? {}
  if (status === 'ready') {
    return (
      <div className="update" role="status">
        <span>新版本 {latest} 已就绪</span>
        <button className="btn small" onClick={() => void desktop!.installUpdate!()}>重启更新</button>
      </div>
    )
  }
  if (desktopOutdated) return <a className="offline" href="/download" target="_blank" rel="noopener">桌面版太旧了，点这里更新</a>
  if (status !== 'manual') return null
  return (
    <div className="update" role="status">
      <span>有新版本 {latest}</span>
      <a className="btn small" href="/download" target="_blank" rel="noopener">去下载</a>
    </div>
  )
}

/** 打开会话只需要对象 ID；已有会话或 Bot 资料时直接复用 */
export type OpenTarget = { id: string; kind?: MemberKind } & Partial<Omit<ListItem, 'id'>>

/** 私聊按对方归并成一行，置顶也记在对方身上 */
function rowId(c: NonNullable<ListItem['conversation']>, meId: string) {
  return c.kind === 'direct' ? c.members.find((m) => m.id !== meId)?.id ?? c.id : c.id
}

/** 只保存在本机的一组选择，比如置顶了哪些会话 */
function useSaved(key: string) {
  const [saved, setSaved] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) ?? '[]'))
    } catch {
      return new Set()
    }
  })
  function toggle(id: string) {
    const next = new Set(saved)
    if (!next.delete(id)) next.add(id)
    localStorage.setItem(key, JSON.stringify([...next]))
    setSaved(next)
  }
  return [saved, toggle] as const
}

export function Badge({ n }: { n: number }) {
  return n > 0 ? <span className="badge">{n > 99 ? '99+' : n}</span> : null
}

/** onNear：鼠标刚移上来，可以提前下载要用的代码 */
function TabButton({ icon, label, on, badge, onNear, onClick }: { icon: IconName; label: string; on: boolean; badge: number; onNear?: () => void; onClick: () => void }) {
  return (
    <button className={on ? 'tab on' : 'tab'} aria-current={on ? 'page' : undefined} onPointerEnter={onNear} onClick={onClick}>
      <span className="tab-icon"><Icon name={icon} size={23} /></span>
      <span className="tab-label">{label}</span>
      <Badge n={badge} />
    </button>
  )
}

function ConvItem({ row, client, state, active, pinned, draft, onClick, onSettings, onMenu }: {
  row: ListItem
  client: ChatClient
  state: State
  active: boolean
  pinned: boolean
  draft?: string
  onClick: () => void
  onSettings: () => void
  onMenu: (at: Point) => void
}) {
  const { conversation: c, bot } = row
  const me = client.me.id
  const unread = c ? client.unread(c) : 0
  const group = !!c && c.kind !== 'direct'
  const fresh = unread && c ? state.messages[c.id]?.filter((m) => m.seq > c.readSeq) : undefined
  const mentioned = group && fresh?.some((m) => m.mentions.includes(me))
  const asking = c && withOpenCards(state, c.id).findLast((m) => m.card?.type === 'decision' && m.card.status === 'pending' && m.card.ownerId === me)?.card
  const status = bot?.setupPending ? <span className="todo">待配置，点击完成接入</span>
    : row.username ? '@' + row.username
    : asking?.type === 'decision' ? <><span className="todo">等你批准</span> {asking.title}</>
    : draft?.trim() ? <><span className="alert">草稿</span> {draft}</>
    : c ? <>{mentioned && <span className="todo">有人 @ 我 </span>}{preview(state, c, me)}</>
    : row.sharedGroup ? `来自群聊「${row.sharedGroup}」`
    : bot ? (bot.online ? '在线' : '离线') : ''
  const agent = bot ?? row.theirs
  const avatar = <Avatar name={row.name} id={row.id} size={40} avatar={row.avatar} vendor={agent?.vendor} online={agent?.online}
    kind={agent ? 'agent' : group ? 'group' : 'human'} members={group ? c.members : undefined} />
  return (
    <div className={`conv ${active ? 'active' : ''} ${pinned ? 'pinned' : ''}`}
      onContextMenu={(e) => { e.preventDefault(); onMenu({ x: e.clientX, y: e.clientY }) }}>
      {bot && (
        <button className="bot-avatar" onClick={onSettings} aria-label={'设置 ' + bot.name} title="Bot 设置">
          {avatar}
          <span className="bot-edit"><Icon name="gear" size={18} /></span>
        </button>
      )}
      <button className="conv-open" onClick={onClick} aria-current={active ? 'true' : undefined}>
        {!bot && avatar}
        <span className="conv-body">
          <span className="conv-row">
            <span className="conv-title">{row.name}</span>
            {!!row.time && <span className="conv-time">{fmtTime(row.time)}</span>}
          </span>
          <span className="conv-row">
            {row.theirs && <BotTag name={row.name} owner={ownerOf(row.theirs, me)} />}
            <MachineTag name={bot?.machine} />
            <span className="conv-preview">{status}</span>
            <Badge n={unread} />
          </span>
        </span>
      </button>
    </div>
  )
}

const THEMES: [Theme, string][] = [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']]

function AccountMenu({ at, client, connected, onClose, onLogout, fallback, onFallback, onFeedback }: {
  at: Point
  client: ChatClient
  connected: boolean
  onClose: () => void
  onLogout: () => void
  fallback?: DesktopChannel
  onFallback: () => void
  /** 现在没有能扫的群二维码时不传 */
  onFeedback?: (() => void) | undefined
}) {
  const [theme, setTheme] = useState(getTheme)
  const { copied, copy } = useCopy()
  const [name, setName] = useState<string>()
  const { busy, error, run } = useAsync()
  const { displayName, username, id, avatar } = client.me
  return (
    <Popover at={at} label="账号" className="card" onClose={onClose}>
      <div className="card-head">
        <Avatar name={displayName} id={id} avatar={avatar} size={48} />
        <div className="row-main">
          <b>{displayName}</b>
          <div className="row-sub">{connected ? '已连接' : '连接中…'}</div>
        </div>
        <button className="icon-btn" title="修改昵称" aria-label="修改昵称" onClick={() => setName(name === undefined ? displayName : undefined)}><Icon name="edit" size={17} /></button>
      </div>
      {name !== undefined && (
        <form className="rename" onSubmit={(e) => {
          e.preventDefault()
          void run(async () => { await client.rename(name); setName(undefined) })
        }}>
          <input className="input small" autoFocus aria-label="昵称" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn small" disabled={busy || !name.trim()}>保存</button>
        </form>
      )}
      {error && <div className="form-error" role="alert">{error}</div>}
      <button className="card-line" title="复制用户名" onClick={() => void copy(username)}>
        <span>用户名</span><span className="my-handle">@{username}</span><Icon name={copied ? 'check' : 'copy'} size={15} />
      </button>
      {client.login.email && (
        <div className="card-line"><span>邮箱</span><span className="my-handle">{client.login.email}</span></div>
      )}
      {client.login.apple && (
        <div className="card-line"><span>Apple 账号</span><span className="my-handle">{client.login.email ? '已关联' : '用它登录，没有公开邮箱'}</span></div>
      )}
      {client.login.google && (
        <div className="card-line"><span>Google 账号</span><span className="my-handle">{client.login.email ? '已关联' : '用它登录，没有绑定邮箱'}</span></div>
      )}
      <div className="card-line">
        <span>外观</span>
        <div className="segmented" role="radiogroup" aria-label="外观">
          {THEMES.map(([v, label]) => (
            <button key={v} role="radio" aria-checked={theme === v} onClick={() => { applyTheme(v); setTheme(v) }}>{label}</button>
          ))}
        </div>
      </div>
      <button className="card-line" onClick={onFallback}>
        <span>兜底唤醒</span>
        <span className="my-handle">{fallback ? `${WAKERS[fallback.via]}${fallback.online ? '' : ' · 电脑没开着'}` : '未设置'}</span>
        <Icon name="gear" size={15} />
      </button>
      {onFeedback && <MenuItem icon="qr" onClick={onFeedback}>用户反馈群</MenuItem>}
      <a className="menu-item" href={REPO} target="_blank" rel="noopener"><Icon name="code" size={18} />GitHub 开源代码</a>
      {!desktop && <a className="menu-item" href="/"><Icon name="home" size={18} />返回首页</a>}
      <MenuItem icon="logout" danger onClick={onLogout}>退出登录</MenuItem>
    </Popover>
  )
}

/** 点聊天里的头像弹出的名片 */
function ProfileCard({ popup: { at, member: m, mention }, meId, busy, onClose, onOpen, onSettings }: {
  popup: Extract<Popup, { type: 'card' }>
  meId: string
  busy: boolean
  onClose: () => void
  onOpen: () => void
  onSettings: () => void
}) {
  const agent = m.kind === 'agent'
  const mine = agent && m.ownerId === meId
  return (
    <Popover at={at} label={m.name} className="card" onClose={onClose}>
      <div className="card-head">
        <Avatar name={m.name} id={m.id} kind={m.kind} avatar={m.avatar} vendor={m.vendor} online={agent ? m.online : undefined} size={48} />
        <div className="row-main">
          <b>{m.name}</b>
          <div className="row-sub">
            {agent ? `${m.seat ? '临时参会' : VENDOR_LABEL[m.vendor ?? 'custom']} · ${m.online ? '在线' : '离线'}` : m.id === meId ? '我' : '联系人'}
          </div>
        </div>
      </div>
      {agent && !m.seat && <div className="card-line"><span>主人</span><span>{mine ? '我' : m.ownerName}</span></div>}
      {m.id !== meId && (
        <div className="card-actions">
          {(!agent || mine || m.allowDirect) && <button className="btn small" disabled={busy} onClick={onOpen}>发消息</button>}
          {mention && <button className="btn ghost small" onClick={() => { onClose(); mention() }}>@ TA</button>}
          {mine && <button className="btn ghost small" onClick={onSettings}>Bot 设置</button>}
        </div>
      )}
    </Popover>
  )
}
