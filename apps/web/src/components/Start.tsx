import { useRef, useState } from 'react'
import { isBridge, type AgentInfo } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { useLocalBots } from '../lib/desktop.ts'
import { chosen, opening, PLAYS, suggest, type Missing, type PlayId } from '../lib/plays.ts'
import { useClientState } from '../lib/view.ts'
import { Avatar, VENDOR_LABEL } from './Avatar.tsx'
import { below, Icon, Popover, useAsync, type Point } from './ui.tsx'

/** 写到一半的内容。去接入 Bot 再回来，都还在 */
export interface Plan {
  play?: PlayId
  text: string
  /** 自己增减过之后的名单，没动过时按玩法推荐 */
  who?: string[]
}

export const NO_PLAN: Plan = { text: '' }

/** 首页：说件事、选好谁来做，建群就开始 */
export function Start({ client, plan, onPlan, onBack, onConnect, onStart }: {
  client: ChatClient
  plan: Plan
  onPlan: (plan: Plan) => void
  onBack: () => void
  /** 去接入某一家，不指定时让他自己选 */
  onConnect: (vendor?: 'claude' | 'codex') => void
  /** 群建好了，把第一句话发进去。friends：接着邀请朋友 */
  onStart: (conversationId: string, text: string, friends: boolean) => void
}) {
  const { agents } = useClientState(client)
  const here = new Set(useLocalBots().map((b) => b.agentId))
  const { busy, error, run } = useAsync()
  const [adding, setAdding] = useState<Point>()
  const input = useRef<HTMLTextAreaElement>(null)

  const slots = plan.who ? chosen(plan.play, agents, plan.who) : suggest(plan.play, agents, here)
  const picked = slots.flatMap((s) => ('bot' in s ? [s.bot] : []))
  const missing = slots.flatMap((s) => ('missing' in s ? [s.missing] : []))
  const rest = agents.filter((a) => !a.setupPending && !picked.includes(a))
  const friends = plan.play === 'friends'
  /** 朋友的 Agent 叫不动它 */
  const deaf = friends ? picked.find((b) => b.access === 'owner') : undefined
  const offline = picked.filter((b) => !b.online && isBridge(b.vendor))
  const setWho = (bots: AgentInfo[]) => onPlan({ ...plan, who: bots.map((b) => b.id) })

  function choose(id: PlayId) {
    const on = plan.play === id
    // 自己写的内容不要被示例盖掉
    const own = plan.text.trim() && !Object.values(PLAYS).some((p) => p.text === plan.text)
    onPlan({ ...(on ? {} : { play: id }), text: own ? plan.text : on ? '' : PLAYS[id].text })
    if (matchMedia('(hover: hover)').matches) input.current?.focus({ preventScroll: true })
  }

  async function go() {
    if (!plan.text.trim()) return input.current?.focus()
    const first = opening(plan.play, plan.text, picked.map((b) => b.name))
    const r = await run(() => client.createConversation('group', picked.map((b) => ({ id: b.id, kind: 'agent' as const })), {
      title: first.title,
      // 一个做一个查时，接着说的话只给正在做的那个
      notifyMode: plan.play === 'check' ? 'mention' : 'all',
    }))
    if (r) onStart(r.conversation.id, first.text, friends)
  }

  const note = missing.includes('computer') ? '在另一台电脑上装好桌面版，用同一个账号登录，打开开关，它就会出现在这里'
    : missing.length ? '接入后回到这里，写好的内容都还在'
    : offline.length ? `${offline.map((b) => b.name).join('、')} 不在线，打开它所在的电脑才会开始`
    : friends ? '建好群就给你邀请链接，发给朋友'
    : ''

  return (
    <div className="start">
      <button type="button" className="icon-btn start-back" aria-label="返回" onClick={onBack}><Icon name="back" size={24} /></button>
      <div className="start-in">
        <h1>拉个群，让它们一起做</h1>
        <p className="start-sub">说件事，选好谁来做。群会自动建好，你在手机上也能看进度。</p>
        <div className="ask">
          <div className="who">
            {slots.map((s) => 'bot' in s ? (
              <span key={s.bot.id} className="who-chip">
                <Avatar name={s.bot.name} id={s.bot.id} kind="agent" vendor={s.bot.vendor} size={22} />
                {s.bot.name}{s.role && <small>{s.role}</small>}
                <button aria-label={`移除 ${s.bot.name}`} onClick={() => setWho(picked.filter((b) => b !== s.bot))}><Icon name="close" size={13} /></button>
              </span>
            ) : (
              <MissingChip key={s.missing} missing={s.missing} role={s.role} onConnect={onConnect}
                onDrop={picked.length ? () => setWho(picked) : undefined} />
            ))}
            {rest.length > 0 && <button className="icon-btn" aria-label="加一个 Bot" title="加一个 Bot" onClick={(e) => setAdding(below(e.currentTarget))}><Icon name="plus" size={17} /></button>}
            {!slots.length && !rest.length && <MissingChip missing="any" onConnect={onConnect} />}
          </div>
          <textarea ref={input} aria-label="想让它们做什么" placeholder="想让它们做什么？" value={plan.text}
            onChange={(e) => onPlan({ ...plan, text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && !busy && picked.length && !missing.length) void go()
            }} />
          {deaf && (
            <p className="row-sub">{deaf.name} 现在只听你的，朋友和他的 Agent 叫不动它。
              <button className="link" disabled={busy} onClick={() => void run(() => client.setAccess(deaf.id, 'ask'))}>改成先问我</button>
            </p>
          )}
          <div className="ask-foot">
            <span className="row-sub">{note}</span>
            {missing.includes('computer') && missing.length === 1 ? <a className="btn" href="/download" target="_blank" rel="noopener">下载 Mac 版</a>
              : missing.length ? <button className="btn" onClick={() => onConnect(vendorOf(missing[0]!))}>去接入</button>
              : <button className="btn" disabled={busy || !picked.length} onClick={() => void go()}>建群并开始</button>}
          </div>
        </div>
        {error && <div className="form-error" role="alert">{error}</div>}
        <p className="plays-label">不知道做什么？点一个试试</p>
        <div className="plays">
          {(Object.keys(PLAYS) as PlayId[]).map((id) => (
            <button key={id} className="play" aria-pressed={plan.play === id} onClick={() => choose(id)}>
              <b>{PLAYS[id].title}</b><span>{PLAYS[id].hint}</span>
            </button>
          ))}
        </div>
      </div>
      {adding && (
        <Popover at={adding} label="加一个 Bot" className="menu" onClose={() => setAdding(undefined)}>
          {rest.map((b) => (
            <button key={b.id} className="menu-item" onClick={() => { setAdding(undefined); setWho([...picked, b]) }}>
              <Avatar name={b.name} id={b.id} kind="agent" vendor={b.vendor} size={22} />{b.name}
            </button>
          ))}
        </Popover>
      )}
    </div>
  )
}

const vendorOf = (m: Missing) => (m === 'claude' || m === 'codex' ? m : undefined)

function MissingChip({ missing, role, onConnect, onDrop }: { missing: Missing; role?: string; onConnect: (vendor?: 'claude' | 'codex') => void; onDrop?: () => void }) {
  const vendor = vendorOf(missing)
  const inside = vendor
    ? <><Avatar name={VENDOR_LABEL[vendor]!} id={vendor} kind="agent" vendor={vendor} size={22} />接入 {VENDOR_LABEL[vendor]}{role && <small>{role}</small>}</>
    : <><Icon name="plus" size={16} />{missing === 'computer' ? '接入另一台电脑' : '先接入一个 Bot'}</>
  return (
    <span className="who-chip missing">
      {missing === 'computer'
        ? <a className="who-connect" href="/download" target="_blank" rel="noopener">{inside}</a>
        : <button className="who-connect" onClick={() => onConnect(vendor)}>{inside}</button>}
      {onDrop && <button aria-label="不用它" onClick={onDrop}><Icon name="close" size={13} /></button>}
    </span>
  )
}
