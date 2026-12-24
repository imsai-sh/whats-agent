import { useEffect, useState, type ReactNode } from 'react'
import { isBridge, type AgentInfo } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { groupRows, type ListItem } from '../lib/conversationList.ts'
import type { FoundAgent } from '../lib/desktop.ts'
import { NOTIFY_MODES, ownerOf, useClientState } from '../lib/view.ts'
import { AccessSettings } from './Access.tsx'
import { Avatar, BotTag, VENDOR_LABEL } from './Avatar.tsx'
import { localHint, LocalAccess, LocalSwitch } from './Connect.tsx'
import { MachineAgents, MachineSettings } from './Machines.tsx'
import { RequestRows } from './Dialogs.tsx'
import { Icon, MachineTag } from './ui.tsx'
import { Badge, type OpenTarget } from './Workspace.tsx'

/** 通讯录里「入群申请」这一项的选中值 */
export const REQUESTS = 'requests'

function RowAvatar({ row, size }: { row: ListItem; size: number }) {
  const group = row.conversation?.kind === 'group' ? row.conversation : undefined
  return <Avatar name={row.name} id={row.id} size={size} avatar={row.avatar} vendor={(row.bot ?? row.theirs)?.vendor} online={(row.bot ?? row.theirs)?.online}
    kind={row.bot || row.theirs ? 'agent' : group ? 'group' : 'human'} members={group?.members} />
}

export function ContactList({ client, rows, localAgents = [], busy, selected, requests, onSelect, onAttach, onError }: {
  client: ChatClient
  rows: ListItem[]
  /** 桌面版在这台电脑上扫描到的 */
  localAgents?: FoundAgent[]
  busy: boolean
  selected: string | null
  requests: number
  onSelect: (id: string) => void
  onAttach: (agent: FoundAgent) => void
  onError: (message: string) => void
}) {
  const { machines } = useClientState(client)
  const [managing, setManaging] = useState<string>()
  const managed = machines.find((m) => m.id === managing)
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  // 命令行 Agent 一直在，用开关启用；OpenClaw、Hermes 的 Bot 接进来后就不用再列
  const onThisComputer = localAgents.filter((a) => isBridge(a.vendor) || !a.bot)
  const group = (label: string, count: number, children: ReactNode) => (
    <section key={label}>
      <button className="list-label fold" aria-expanded={!folded[label]} onClick={() => setFolded({ ...folded, [label]: !folded[label] })}>
        <Icon name={folded[label] ? 'right' : 'down'} size={13} />{label}<span>{count}</span>
      </button>
      {!folded[label] && children}
    </section>
  )
  return (
    <>
      <button className={selected === REQUESTS ? 'contact active' : 'contact'} onClick={() => onSelect(REQUESTS)}>
        <span className="contact-icon"><Icon name="bell" /></span>
        <span className="contact-name">入群申请</span>
        <Badge n={requests} />
      </button>
      {onThisComputer.length > 0 && group('这台电脑上的 Agent', onThisComputer.length, onThisComputer.map((a) => (
        <div key={a.key} className="local-agent">
          <Avatar name={a.name} id={a.key} kind="agent" vendor={a.vendor} size={36} />
          <div className="row-main">
            <div className="contact-name">{a.name}</div>
            <div className="row-sub" title={localHint(a)}>{localHint(a)}<LocalAccess client={client} agent={a} onError={onError} /></div>
          </div>
          {isBridge(a.vendor)
            ? <LocalSwitch client={client} agent={a} onError={onError} />
            : <button className="btn ghost small" disabled={busy} onClick={() => onAttach(a)}>接入</button>}
        </div>
      )))}
      {machines.map((m) => (
        <section key={m.id} className="machine-group">
          <div className="machine-head">
            <button className="list-label fold" aria-expanded={!folded[m.id]} onClick={() => setFolded({ ...folded, [m.id]: !folded[m.id] })}>
              <Icon name={folded[m.id] ? 'right' : 'down'} size={13} /><i className={m.online ? 'dot on' : 'dot'} />{m.name}{!m.online && '（离线）'}
            </button>
            <button className="icon-btn" aria-label={`管理 ${m.name}`} onClick={() => setManaging(m.id)}><Icon name="gear" size={14} /></button>
          </div>
          {!folded[m.id] && <MachineAgents client={client} machine={m} onError={onError} />}
        </section>
      ))}
      {managed && <MachineSettings key={managed.id} client={client} machine={managed} onClose={() => setManaging(undefined)} />}
      {groupRows(rows).map(({ label, rows }) => group(label, rows.length,
        [...rows].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map((row) => (
          <button key={row.id} className={selected === row.id ? 'contact active' : 'contact'} onClick={() => onSelect(row.id)}>
            <RowAvatar row={row} size={36} />
            <span className="row-main">
              <span className="contact-name block">{row.name}</span>
              <MachineTag name={row.bot?.machine} />
            </span>
            {row.bot?.setupPending ? <span className="todo">待配置</span> : row.bot && <BotTag name={row.name} vendor={row.bot.vendor} />}
            {row.theirs && <BotTag name={row.name} owner={ownerOf(row.theirs, client.me.id)} />}
          </button>
        ))))}
    </>
  )
}

/** 联系人开放了单聊的 Bot */
function TheirBots({ client, userId, busy, onOpen }: { client: ChatClient; userId: string; busy: boolean; onOpen: (row: OpenTarget) => void }) {
  const [bots, setBots] = useState<AgentInfo[]>([])
  useEffect(() => {
    let current = true
    client.userAgents(userId).then((list) => current && setBots(list.filter((a) => a.allowDirect)), () => {})
    return () => { current = false }
  }, [client, userId])
  if (!bots.length) return null
  return (
    <section className="access">
      <h4>TA 的 Bot</h4>
      {bots.map((b) => (
        <div key={b.id} className="member">
          <Avatar name={b.name} id={b.id} kind="agent" vendor={b.vendor} size={36} />
          <span className="row-main">{b.name}</span>
          <button className="btn ghost small" disabled={busy} onClick={() => onOpen({ id: b.id, kind: 'agent' })}>发消息</button>
        </div>
      ))}
    </section>
  )
}

/** 右侧资料页。没有 row 时显示入群申请 */
export function ContactPane({ client, row, busy, onBack, onOpen, onSettings }: {
  client: ChatClient
  row?: ListItem
  busy: boolean
  onBack: () => void
  onOpen: (row: OpenTarget) => void
  onSettings: (id: string) => void
}) {
  const state = useClientState(client)
  const group = row?.conversation?.kind === 'group' ? row.conversation : undefined
  const bot = row?.bot
  return (
    <div className="pane">
      <header className="chat-head">
        <button type="button" className="icon-btn chat-back" aria-label="返回" onClick={onBack}><Icon name="back" size={24} /></button>
        <div className="chat-title"><div className="chat-name">{row ? '资料' : '入群申请'}</div></div>
      </header>
      {!row ? (
        <div className="pane-body">
          <p className="hint">别人邀请你的 Bot 入群时需要你批准。Bot 掌握你的私人信息，请只批准你信任的群。</p>
          <RequestRows client={client} requests={state.requests} />
        </div>
      ) : (
        <div className="pane-body profile">
          <div className="profile-head">
            <RowAvatar row={row} size={72} />
            <div className="row-main">
              <h2>{row.name}</h2>
              <div className="row-sub">{bot ? '我的 Bot' : row.theirs ? `${ownerOf(row.theirs, client.me.id)} 的 Bot` : group ? '群聊' : '联系人'}</div>
            </div>
          </div>
          <dl>
            {row.theirs && <><dt>平台</dt><dd>{VENDOR_LABEL[row.theirs.vendor ?? 'custom']}</dd></>}
            {bot && <><dt>平台</dt><dd>{VENDOR_LABEL[bot.vendor] ?? bot.vendor}</dd></>}
            {bot?.machine && <><dt>所在机器</dt><dd><MachineTag name={bot.machine} /></dd></>}
            {bot && <><dt>状态</dt><dd>{bot.setupPending ? '待完成接入' : bot.online ? '在线' : '离线'}</dd></>}
            {bot && <><dt>接入时间</dt><dd>{new Date(bot.createdAt).toLocaleDateString('zh-CN')}</dd></>}
            {group && <><dt>成员</dt><dd>{group.members.map((m) => m.name).join('、')}</dd></>}
            {group && <><dt>通知 Bot</dt><dd>{NOTIFY_MODES[group.notifyMode].label}</dd></>}
            {row.sharedGroup && <><dt>来自</dt><dd>群聊「{row.sharedGroup}」</dd></>}
          </dl>
          {!bot && !row.theirs && !group && <TheirBots key={row.id} client={client} userId={row.id} busy={busy} onOpen={onOpen} />}
          {bot && !bot.setupPending && <AccessSettings client={client} agent={bot} />}
          <div className="profile-actions">
            {bot?.setupPending
              ? <button className="btn" onClick={() => onSettings(row.id)}>完成接入</button>
              : <button className="btn" disabled={busy} onClick={() => onOpen(row)}>发消息</button>}
            {bot && !bot.setupPending && <button className="btn ghost" onClick={() => onSettings(row.id)}>Bot 设置</button>}
          </div>
        </div>
      )}
    </div>
  )
}
