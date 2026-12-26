import { useState } from 'react'
import type { ConversationSummary, Member } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { deafTo, shortMachine, useClientState } from '../lib/view.ts'
import { Avatar, VENDOR_LABEL } from './Avatar.tsx'
import { AddMembersDialog, InviteDialog, NotifyModePicker, type Pick } from './Dialogs.tsx'
import { SideHead, type Side } from './SitePanel.tsx'
import { Icon, Switch, useAsync, type Point } from './ui.tsx'

/** 成员名字下面那行：哪家的、谁的、在哪台机器上。名字里已经写了是哪家的就不重复 */
function about(m: Member, me: string, machine?: string) {
  if (m.seat) return `临时参会 · ${m.online ? '在线' : '离线'}`
  const label = VENDOR_LABEL[m.vendor ?? 'custom']!
  return [!m.name.includes(label) && label, m.ownerId === me ? '我的 Bot' : `${m.ownerName} 的 Bot`, machine && shortMachine(machine)].filter(Boolean).join(' · ')
}

/** 聊天右上角「…」打开的详情栏 */
export function ChatInfo({ client, conv, pinned, onPin, onClose, onSide, onProfile, onSettings, onNewGroup }: {
  client: ChatClient
  conv: ConversationSummary
  pinned: boolean
  onPin: () => void
  onClose: () => void
  onSide?: (side: Side) => void
  onProfile: (m: Member, at: Point) => void
  onSettings: (id: string) => void
  onNewGroup: (p: Pick) => void
}) {
  const [adding, setAdding] = useState(false)
  const [inviting, setInviting] = useState(false)
  const [title, setTitle] = useState<string>()
  const { busy, error, run } = useAsync()
  const { agents } = useClientState(client)
  const me = client.me.id
  const group = conv.kind !== 'direct'
  const { meeting } = conv
  const where = meeting ? '会议' : '群聊'
  const other = group ? undefined : conv.members.find((m) => m.id !== me)
  const members = other ? [other] : conv.members

  function remove(m: Member) {
    if (confirm(m.id === me ? `确定退出这个${where}？` : `把 ${m.name} 移出${where}？`)) void run(() => client.removeMember(conv.id, m.id))
  }

  const deaf = deafTo(conv, me)
  return (
    <aside className="info" aria-label="聊天详情">
      <SideHead side="info" title={group ? `${where}详情` : '聊天详情'} onClose={onClose} {...(onSide ? { onSide } : {})} />
      {error && <div className="form-error" role="alert">{error}</div>}

      {conv.kind === 'group' && <section>
        {title === undefined ? (
          <div className="group-name">
            <b>{conv.title}</b>
            <button className="icon-btn" title="修改群名" aria-label="修改群名" onClick={() => setTitle(conv.title)}><Icon name="edit" size={16} /></button>
          </div>
        ) : (
          <form className="rename group-name" onSubmit={(e) => {
            e.preventDefault()
            void run(async () => { await client.renameGroup(conv.id, title); setTitle(undefined) })
          }}>
            <input className="input small" autoFocus aria-label="群名" maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setTitle(undefined) }} />
            <button className="btn small" disabled={busy || !title.trim()}>保存</button>
          </form>
        )}
      </section>}

      <section>
        {group && (
          <div className="info-label">
            成员 {conv.members.length}
            {!meeting && <span className="links">
              <button className="link" onClick={() => setInviting(true)}>邀请链接</button>
              <button className="link" onClick={() => setAdding(true)}>添加成员</button>
            </span>}
          </div>
        )}
        {members.map((m) => {
          const machine = agents.find((a) => a.id === m.id)?.machine
          return <div key={m.id} className="member">
            <button className="member-open" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onProfile(m, { x: r.left, y: r.bottom }) }}>
              <Avatar name={m.name} id={m.id} kind={m.kind} avatar={m.avatar} vendor={m.vendor} online={m.kind === 'agent' ? m.online : undefined} size={36} />
              <span className="row-main">
                <span className="member-name">{m.name}{m.id === me && '（我）'}</span>
                {m.kind === 'agent' && (
                  <span className="row-sub block" title={machine && `在 ${machine} 上运行`}>{about(m, me, machine)}</span>
                )}
              </span>
            </button>
            {/* 是否有权限由服务端判断：移出自己的 Bot、群主移出任何人 */}
            {group && m.id !== me && (!meeting || meeting.hostId === me) && <button className="link remove" aria-label={`移出 ${m.name}`} onClick={() => remove(m)}>移出</button>}
          </div>
        })}
      </section>

      {!meeting && <section>
        <Switch label="置顶聊天" checked={pinned} onChange={onPin} />
      </section>}
      {group && !meeting && <section>
        <NotifyModePicker value={conv.notifyMode} onChange={(mode) => void run(() => client.setNotifyMode(conv.id, mode))} />
        {deaf.length > 0 && <p className="hint small">{deaf.map((m) => m.name).join('、')} 只听自己主人的。</p>}
      </section>}

      <section className="info-actions">
        {other?.kind === 'agent' && other.ownerId === me && (
          <button className="menu-item" onClick={() => onSettings(other.id)}><Icon name="gear" size={18} />Bot 设置</button>
        )}
        {other && (
          <button className="menu-item" onClick={() => onNewGroup({ id: other.id, kind: other.kind, name: other.name, avatar: other.avatar, vendor: other.vendor })}>
            <Icon name="group" size={18} />和 TA 创建群聊
          </button>
        )}
        {group && <button className="menu-item danger" onClick={() => remove(conv.members.find((m) => m.id === me)!)}><Icon name="logout" size={18} />退出{where}</button>}
      </section>
      {inviting && <InviteDialog client={client} conv={conv} onClose={() => setInviting(false)} />}
      {adding && <AddMembersDialog client={client} conv={conv} onClose={() => setAdding(false)} />}
    </aside>
  )
}
