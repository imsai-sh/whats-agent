import { useState } from 'react'
import type { DecisionCard, Member, MessageBody, StoredMessage, TaskCard, TaskStep } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { fmtDuration, TASK_STATUS, useNow } from '../lib/view.ts'
import { Icon, useAsync } from './ui.tsx'

/** 收起时只露出最近几步，够看出它在做什么 */
const RECENT_STEPS = 4

export function CardView({ m, sender, client }: { m: StoredMessage; sender?: Member; client: ChatClient }) {
  const props = { m, sender, client, mine: sender?.ownerId === client.me.id }
  return m.card!.type === 'task' ? <Task {...props} card={m.card as TaskCard} /> : <Decision {...props} card={m.card as DecisionCard} />
}

interface CardProps<C> {
  m: StoredMessage
  card: C
  sender?: Member
  client: ChatClient
  /** 这是我的 Bot，我能批准和停止 */
  mine: boolean
}

function Task({ m, card, sender, client, mine }: CardProps<TaskCard>) {
  const [expanded, setExpanded] = useState(false)
  const { busy, error, run } = useAsync()
  const active = card.status === 'running' || card.status === 'waiting'
  const offline = active && sender?.online === false
  const now = useNow(active && !offline)
  const steps = expanded ? card.steps : active ? card.steps.slice(-RECENT_STEPS) : []
  const hidden = card.steps.length - steps.length
  const time = fmtDuration((card.endedAt ?? (offline ? card.updatedAt : now)) - card.startedAt)
  const status = offline ? '电脑已离线' : card.stopRequested && active ? '正在停止' : TASK_STATUS[card.status]

  return (
    <div className={`card-msg task ${offline ? 'offline-task' : card.status}`}>
      <div className="card-top">
        <span className="task-mark" aria-hidden="true">
          {active && !offline ? <span className="spinner tiny" /> : <Icon name={card.status === 'done' ? 'check' : card.status === 'stopped' ? 'stop' : 'alert'} size={15} />}
        </span>
        <span className="row-main">{card.echo ? <>{status}<span className="task-time"> · {time}</span></> : card.title}</span>
        {mine && active && !card.stopRequested && (
          <button className="btn ghost small" disabled={busy} onClick={() => void run(() => client.stopTask(m.conversationId, m.seq))}>停止</button>
        )}
      </div>
      {steps.length > 0 && <ol className="steps">{steps.map((s) => <Step key={s.id} step={s} detail={expanded} />)}</ol>}
      {card.note && <p className="card-note">{card.note}</p>}
      {offline && !card.note && <p className="card-note">它所在的电脑离线了，重新上线后会重新开始。</p>}
      {error && <p className="card-note alert" role="alert">{error}</p>}
      {(!card.echo || hidden > 0 || expanded) && <div className="card-foot">
        {!card.echo && <span>{status} · {time}</span>}
        {(hidden > 0 || expanded) && (
          <button className="link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起' : `查看全部 ${card.steps.length} 步`}
          </button>
        )}
      </div>}
    </div>
  )
}

/** 回答下面：干了多久、做了哪几步。什么都没做就不显示 */
export function TaskTrace({ task }: { task: NonNullable<MessageBody['task']> }) {
  const [open, setOpen] = useState(false)
  if (!task.steps.length) return null
  return (
    <div className="trace">
      <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
        用了 {fmtDuration(task.endedAt - task.startedAt)} · {task.steps.length} 步<Icon name={open ? 'down' : 'right'} size={11} />
      </button>
      {open && <ol className="steps">{task.steps.map((s) => <Step key={s.id} step={s} detail />)}</ol>}
    </div>
  )
}

function Step({ step, detail }: { step: TaskStep; detail: boolean }) {
  return (
    <li className={step.status}>
      <Icon name={step.status === 'done' ? 'check' : step.status === 'failed' ? 'close' : 'right'} size={12} />
      <span className="row-main">
        {step.label}
        {detail && step.detail && <pre>{step.detail}</pre>}
      </span>
    </li>
  )
}

/** 超过这么多字，框里就要滚动了 */
const LONG = 400

function Decision({ m, card, sender, client, mine }: CardProps<DecisionCard>) {
  const { busy, error, run } = useAsync()
  const pending = card.status === 'pending'
  const chosen = card.options.find((o) => o.id === card.choice)
  return (
    <div className={`card-msg decision ${card.status}`}>
      <div className="card-top">
        <span className="task-mark" aria-hidden="true"><Icon name={pending ? 'alert' : card.status === 'decided' ? 'check' : 'close'} size={15} /></span>
        <span className="row-main">{card.title}</span>
      </div>
      {card.detail && !card.title.includes(card.detail) && <pre className="card-detail" tabIndex={0}>{card.detail}</pre>}
      {pending && (card.detail?.length ?? 0) > LONG && <div className="card-note">共 {card.detail!.length} 字，往下滚动看完再决定</div>}
      {error && <p className="card-note alert" role="alert">{error}</p>}
      {pending && mine ? (
        <div className="card-options">
          {card.options.map((o) => (
            <button key={o.id} className={`btn small ${o.tone === 'primary' ? '' : o.tone === 'danger' ? 'danger' : 'ghost'}`} disabled={busy}
              onClick={() => void run(() => client.choose(m.conversationId, m.seq, o.id))}>{o.label}</button>
          ))}
        </div>
      ) : (
        <div className="card-foot">
          <span>{pending ? `等 ${sender?.ownerName ?? '主人'} 决定` : card.status === 'decided' ? `${mine ? '你' : sender?.ownerName ?? '主人'}选择了「${chosen?.label ?? card.choice}」` : '已取消'}</span>
        </div>
      )}
    </div>
  )
}
