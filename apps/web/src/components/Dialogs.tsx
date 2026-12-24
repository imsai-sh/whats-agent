import { useEffect, useId, useState, type ReactNode } from 'react'
import type { AgentInfo, ConversationSummary, Invite, JoinRequest, NotifyMode } from '@agent-im/protocol'
import { encode } from 'uqr'
import type { ChatClient } from '../lib/client.ts'
import { listItems } from '../lib/conversationList.ts'
import { localOnly, NOTIFY_MODES, useClientState, usePeopleSearch } from '../lib/view.ts'
import { Avatar, VENDOR_LABEL } from './Avatar.tsx'
import { Icon, Modal, useAsync, useCopy } from './ui.tsx'

// ---------------- 入群申请 ----------------

export function RequestRows({ client, requests }: { client: ChatClient; requests: JoinRequest[] }) {
  const { error, busy, run } = useAsync()
  return (
    <>
      {error && <div className="form-error">{error}</div>}
      {requests.length === 0 && <p className="empty-list">没有待处理的申请</p>}
      <div className="rows">
        {requests.map((r) => (
          <div key={r.id} className="row-item">
            <div className="row-main">
              <b>{r.requestedByName}</b> 想把 <b>{r.agentName}</b> 拉进群「{r.conversationTitle}」
            </div>
            <button className="btn small" disabled={busy} onClick={() => run(() => client.decide(r.id, true))}>
              批准
            </button>
            <button className="btn ghost small" disabled={busy} onClick={() => run(() => client.decide(r.id, false))}>
              拒绝
            </button>
          </div>
        ))}
      </div>
    </>
  )
}

// ---------------- 邀请链接 ----------------

export function InviteDialog({ client, conv, onClose }: { client: ChatClient; conv: ConversationSummary; onClose: () => void }) {
  return (
    <Modal title={`邀请加入「${conv.title}」`} onClose={onClose}>
      <p className="hint">对方扫码或打开链接，登录后就能进群。新成员能看到群里之前的消息。</p>
      <InviteCard client={client} conversationId={conv.id} />
    </Modal>
  )
}

/** 搜对方的昵称或用户名，或者让对方扫我的码 */
export function AddFriendDialog({ client, onClose, onOpen }: { client: ChatClient; onClose: () => void; onOpen: (userId: string) => void }) {
  const [query, setQuery] = useState('')
  const { q, users, failed, searching } = usePeopleSearch(client, query)
  return (
    <Modal title="添加朋友" onClose={onClose}>
      <div className="add-friend">
        <label className="search">
          <Icon name="search" size={16} />
          <input type="search" autoFocus placeholder="搜对方的昵称或用户名" aria-label="搜对方的昵称或用户名" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {q ? (
          <div className="rows">
            {users?.map((u) => (
              <div key={u.id} className="row-item">
                <Avatar name={u.displayName} id={u.id} avatar={u.avatar} size={36} />
                <span className="row-main">{u.displayName}<span className="row-sub block">@{u.username}</span></span>
                <button className="btn ghost small" onClick={() => onOpen(u.id)}>聊天</button>
              </div>
            ))}
            {!users?.length && (
              <p className="empty-list" role="status">{failed ? '暂时无法搜索，请稍后再试' : searching ? '搜索中…' : '没有找到。核对一下用户名，或者把你的邀请链接发给对方'}</p>
            )}
          </div>
        ) : (
          <>
            <p className="hint">或者让对方扫码、打开链接，登录后就能和你聊天。朋友也可以搜你的用户名 <b>@{client.me.username}</b>。</p>
            <InviteCard client={client} />
          </>
        )}
      </div>
    </Modal>
  )
}

/** 二维码和链接。不带会话时，对方进来是和我私聊 */
function InviteCard({ client, conversationId }: { client: ChatClient; conversationId?: string }) {
  const [invite, setInvite] = useState<Invite>()
  const { error, run } = useAsync()
  const { copied, copy } = useCopy()
  useEffect(() => {
    void run(async () => setInvite(await client.invite(conversationId)))
  }, [])

  return (
    <>
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="qr">{invite ? <QrCode text={invite.url} /> : !error && <span className="spinner" />}</div>
      {invite && (
        <>
          <div className="copy-fields">
            <div className="copy-field">
              <code>{invite.url}</code>
              <button className="btn small" onClick={() => void copy(invite.url)}>{copied ? '已复制 ✓' : '复制链接'}</button>
            </div>
          </div>
          <p className="hint small">{new Date(invite.expiresAt).toLocaleDateString('zh-CN')} 前有效。{localOnly && '现在用的是本机地址，手机和其他电脑打不开这个链接。'}</p>
        </>
      )}
    </>
  )
}

function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 2 })
  const path = data.flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ''))).join('')
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="邀请二维码" shapeRendering="crispEdges">
      <path fill="#fff" d={`M0 0h${size}v${size}H0z`} />
      <path fill="#000" d={path} />
    </svg>
  )
}

// ---------------- 选人（用户 + Agent） ----------------

export type Pick = { id: string; kind: 'human' | 'agent'; name: string; avatar?: string; vendor?: string; ownerName?: string; needsApproval?: boolean }

function PickRow({ p, on, sub, onToggle, children }: { p: Pick; on: boolean; sub?: string; onToggle: () => void; children?: ReactNode }) {
  return (
    <div className="pick">
      <button role="checkbox" aria-checked={on} className="pick-main" onClick={onToggle}>
        <span className="tick">{on && <Icon name="check" size={13} />}</span>
        <Avatar name={p.name} id={p.id} kind={p.kind} avatar={p.avatar} vendor={p.vendor} size={32} />
        <span className="row-main">{p.name}{sub && <span className="row-sub block">{sub}</span>}</span>
      </button>
      {children}
    </div>
  )
}

function PeoplePicker({ client, exclude, picked, onChange }: {
  client: ChatClient
  exclude?: Set<string>
  picked: Pick[]
  onChange: (p: Pick[]) => void
}) {
  const state = useClientState(client)
  const [query, setQuery] = useState('')
  const { q, users, failed, searching } = usePeopleSearch(client, query)
  /** 展开的联系人和他们的 Bot；null 表示正在读取 */
  const [bots, setBots] = useState<Record<string, AgentInfo[] | null>>({})

  useEffect(() => {
    void client.refresh().catch(() => {})
  }, [client])

  const rows = listItems(state, client.me.id, q, users).filter((r) => !r.conversation || r.conversation.kind === 'direct')
  const mine = rows.filter((r) => r.bot && !r.bot.setupPending && !exclude?.has(r.id))
  const contacts = rows.filter((r) => !r.bot && !r.theirs)
  const on = (id: string) => picked.some((p) => p.id === id)
  const row = (p: Pick, sub?: string, children?: ReactNode) => (
    <PickRow key={p.id} p={p} on={on(p.id)} sub={sub} children={children}
      onToggle={() => onChange(on(p.id) ? picked.filter((x) => x.id !== p.id) : [...picked, p])} />
  )

  async function toggleBots(id: string) {
    if (id in bots) return setBots(({ [id]: _, ...rest }) => rest)
    setBots((cur) => ({ ...cur, [id]: null }))
    const list = await client.userAgents(id).catch(() => [])
    setBots((cur) => (id in cur ? { ...cur, [id]: list } : cur))
  }

  return (
    <div className="picker">
      <div className="picker-from">
        <label className="search">
          <Icon name="search" size={16} />
          <input type="search" autoFocus placeholder="搜索 Bot、用户名或昵称" aria-label="搜索 Bot、用户名或昵称" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="picker-list">
          {mine.length > 0 && <div className="list-label">我的 Bot</div>}
          {mine.map((r) => row({ id: r.id, kind: 'agent', name: r.name, vendor: r.bot!.vendor }, r.name.includes(VENDOR_LABEL[r.bot!.vendor]!) ? undefined : VENDOR_LABEL[r.bot!.vendor]))}
          {contacts.length > 0 && <div className="list-label">联系人</div>}
          {contacts.map((u) => {
            const list = bots[u.id]
            const expanded = u.id in bots
            const more = (
              <button className="link" aria-expanded={expanded} onClick={() => void toggleBots(u.id)}>
                TA 的 Bot<Icon name={expanded ? 'down' : 'right'} size={12} />
              </button>
            )
            const sub = u.username && `@${u.username}`
            return (
              <div key={u.id}>
                {exclude?.has(u.id) ? (
                  <div className="pick joined">
                    <div className="pick-main"><span className="tick" /><Avatar name={u.name} id={u.id} avatar={u.avatar} size={32} /><span className="row-main">{u.name}<span className="row-sub block">已在群里</span></span></div>
                    {more}
                  </div>
                ) : row({ id: u.id, kind: 'human', name: u.name, avatar: u.avatar }, sub, more)}
                {expanded && (
                  <div className="indent">
                    {list?.filter((a) => !exclude?.has(a.id)).map((a) =>
                      row({ id: a.id, kind: 'agent', name: a.name, vendor: a.vendor, ownerName: u.name, needsApproval: true }, `入群需要 ${u.name} 批准`))}
                    {!list?.length && <div className="row-sub">{list ? 'TA 还没有接入 Bot' : '正在读取…'}</div>}
                  </div>
                )}
              </div>
            )
          })}
          {failed && <p className="empty-list">暂时无法搜索新联系人</p>}
          {!mine.length && !contacts.length && !failed && (
            <p className="empty-list">{searching ? '搜索中…' : q ? '没有找到匹配项' : '搜索朋友的用户名或昵称'}</p>
          )}
        </div>
      </div>
      <div className="picker-to">
        <div className="list-label">已选 {picked.length}</div>
        {picked.map((p) => (
          <div key={p.id} className="picked">
            <Avatar name={p.name} id={p.id} kind={p.kind} avatar={p.avatar} vendor={p.vendor} size={26} />
            <span className="row-main">{p.name}</span>
            <button className="icon-btn" aria-label={`移除 ${p.name}`} onClick={() => onChange(picked.filter((x) => x.id !== p.id))}><Icon name="close" size={14} /></button>
          </div>
        ))}
      </div>
    </div>
  )
}

// ---------------- 创建群聊 / 添加成员 ----------------

/** 群里说话谁收到。建群时选，之后在群详情里也能改 */
export function NotifyModePicker({ value, onChange }: { value: NotifyMode; onChange: (mode: NotifyMode) => void }) {
  const name = useId()
  return (
    <fieldset className="modes">
      <legend>你在群里说话，哪些 Bot 收到</legend>
      {(['all', 'mention'] as const).map((mode) => (
        <label key={mode}>
          <input type="radio" name={name} checked={value === mode} onChange={() => onChange(mode)} />
          <span className="row-main">{NOTIFY_MODES[mode].label}<span className="row-sub block">{NOTIFY_MODES[mode].hint}</span></span>
        </label>
      ))}
    </fieldset>
  )
}

export function NewGroupDialog({ client, initial, onClose, onCreated }: {
  client: ChatClient
  initial: Pick[]
  onClose: () => void
  onCreated: (id: string) => void
}) {
  const [title, setTitle] = useState('')
  const [picked, setPicked] = useState<Pick[]>(initial)
  const [mode, setMode] = useState<NotifyMode>('all')
  const [notice, setNotice] = useState('')
  const { busy, error, run } = useAsync()

  async function create() {
    const members = picked.map((p) => ({ id: p.id, kind: p.kind }))
    const r = await run(() => client.createConversation('group', members, { title: title.trim() || undefined, notifyMode: mode }))
    if (!r) return
    if (r.pending.length) {
      setNotice(`已创建，${r.pending.map((x) => x.agentName).join('、')} 需要主人批准后才会加入`)
      setTimeout(() => onCreated(r.conversation.id), 1500)
    } else onCreated(r.conversation.id)
  }

  return (
    <Modal title="创建群聊" onClose={onClose} wide>
      <input className="input" placeholder="群名称（可不填）" aria-label="群名称" maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} />
      <PeoplePicker client={client} picked={picked} onChange={setPicked} />
      {picked.some((p) => p.kind === 'agent') && <NotifyModePicker value={mode} onChange={setMode} />}
      {error && <div className="form-error" role="alert">{error}</div>}
      {notice && <div className="form-ok" role="status">{notice}</div>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn" disabled={busy || !!notice || !picked.length} onClick={() => void create()}>创建</button>
      </div>
    </Modal>
  )
}

export function AddMembersDialog({ client, conv, onClose }: { client: ChatClient; conv: ConversationSummary; onClose: () => void }) {
  const [picked, setPicked] = useState<Pick[]>([])
  const [notice, setNotice] = useState('')
  const { busy, error, run } = useAsync()

  function add() {
    setNotice('')
    void run(async () => {
      const waiting: string[] = []
      for (const p of picked) {
        const r = await client.addMember(conv.id, { id: p.id, kind: p.kind })
        if (r.request) waiting.push(p.name)
        // 逐个移出已选，中途失败时只剩没加成的
        setPicked((cur) => cur.filter((x) => x.id !== p.id))
      }
      if (waiting.length) setNotice(`已发送入群申请，${waiting.join('、')} 需要主人批准后才会加入`)
      else onClose()
    })
  }

  return (
    <Modal title="添加成员" onClose={onClose} wide>
      <PeoplePicker client={client} exclude={new Set(conv.members.map((m) => m.id))} picked={picked} onChange={setPicked} />
      {error && <div className="form-error" role="alert">{error}</div>}
      {notice && <div className="form-ok" role="status">{notice}</div>}
      <div className="modal-actions">
        <button className="btn ghost" onClick={onClose}>{notice ? '完成' : '取消'}</button>
        <button className="btn" disabled={busy || !picked.length} onClick={add}>添加</button>
      </div>
    </Modal>
  )
}
