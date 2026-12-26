import { useState } from 'react'
import { isBridge, isFromOutsider, isGateway, VENDORS, type ConversationSummary, type Delivery, type DeliveryStep, type Member, type StoredMessage, type Vendor } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { fmtDuration, isClosed, useNow } from '../lib/view.ts'
import { Icon, useAsync, type IconName } from './ui.tsx'

/** 进度条：done 段已完成，第 done+1 段是当前进行中的一段（tone 决定颜色） */
function Bar({ total, done, tone }: { total: number; done: number; tone: 'ok' | 'wait' | 'bad' }) {
  return (
    <span className={`pbar ${tone}`}>
      {Array.from({ length: total }, (_, i) => (
        <i key={i} className={i < done ? 'done' : i === done ? 'cur' : ''} />
      ))}
    </span>
  )
}

/** Agent 的 4 段：发到服务器 → 进它的收件箱 → 它获取消息（处理中）→ 处理完 */
function deliveryDone(d: Delivery) {
  return d.status === 'acked' ? 4 : d.status === 'delivered' ? 3 : 2
}

/** 一句话状态。细节（在等什么、什么时候提醒、每步耗时）点开看 */
function summary(deliveries: Delivery[], name: (id: string) => string): [IconName, string, 'ok' | 'wait' | 'bad'] {
  if (deliveries.length > 1) {
    const taken = deliveries.filter((d) => d.status === 'acked' || d.status === 'delivered').length
    const failed = deliveries.filter((d) => failedDelivery(d)).length
    const text = `${taken}/${deliveries.length} 个 Bot 已收取${failed ? `，${failed} 个提醒失败` : ''}`
    return [failed ? 'alert' : taken === deliveries.length ? 'checks' : 'clock', text, failed ? 'bad' : taken === deliveries.length ? 'ok' : 'wait']
  }
  const d = deliveries[0]!
  const who = name(d.agentId)
  if (failedDelivery(d)) return ['alert', d.status === 'pending' ? `没能送达 ${who}` : `没能提醒 ${who}，消息已留在收件箱`, 'bad']
  switch (d.status) {
    case 'delivered': return ['checks', `${who} 正在处理`, 'ok']
    case 'acked': return ['checks', `${who} 已处理`, 'ok']
    case 'reminded': return ['clock', `已提醒 ${who}，等待收取`, 'wait']
    default: return ['clock', `已发送，等待 ${who} 收取`, 'wait']
  }
}

const failedDelivery = (d: Delivery) => d.status === 'no_wake' || d.status === 'remind_failed' || (d.status === 'pending' && !!d.error)

const NOT_NOTIFIED = {
  no_mention: '已发送，没有 @ Bot，不会通知它们',
  bot_limit: 'Bot 之间连续对话已达上限，这条没有通知 Bot，有人发言后恢复',
  owner_only: '已发送',
}

/** 叫了只听主人的 Agent：它收不到，要说清楚。它的主人看到了可以顺手放行 */
export function OwnerOnlyNote({ client, m, conv }: { client: ChatClient; m: StoredMessage; conv: ConversationSummary }) {
  const { busy, error, run } = useAsync()
  if (m.card || m.system) return null
  const toEveryone = !m.mentions.length && m.agentsNotNotified === 'owner_only'
  const sender = conv.members.find((x) => x.id === m.senderId)
  const deaf = conv.members.filter((x) => isClosed(conv, x) && x.id !== m.senderId && (toEveryone || m.mentions.includes(x.id))
    && isFromOutsider(m, sender ?? { id: m.senderId }, x) && !m.deliveries?.some((d) => d.agentId === x.id))
  if (!deaf.length) return null
  // 没点名时说不清是在找谁，只在点了名时让主人放行
  const mine = deaf.filter((x) => x.ownerId === client.me.id && (!toEveryone || m.followUpTo === x.id))
  const others = deaf.filter((x) => !mine.includes(x))
  return (
    <>
      {others.length > 0 && <div className="status">{others.map((x) => x.name).join('、')} 只听主人的，没有收到这条</div>}
      {mine.map((x) => (
        <div key={x.id} className="status">
          {x.name} 只听你的，没有收到这条
          <button className="link" disabled={busy} onClick={() => void run(() => client.setAccess(x.id, 'ask', { conversationId: conv.id, seq: m.seq }))}>改成先问我</button>
        </div>
      ))}
      {error && <div className="status bad" role="alert">{error}</div>}
    </>
  )
}

/** 最新一条消息下方的状态，点击展开完整投递过程 */
export function MessageStatus({ m, conv }: { m: StoredMessage; conv: ConversationSummary }) {
  const deliveries = m.deliveries ?? []
  const [open, setOpen] = useState(false)
  const nowMs = useNow(open && deliveries.some((d) => d.status !== 'acked'))

  const seats = conv.members.filter((x) => x.seat && x.id !== m.senderId)
  if (seats.length) {
    const taken = seats.filter((x) => (x.readSeq ?? 0) >= m.seq).length
    const all = taken === seats.length
    return (
      <div className={`status ${all ? 'ok' : 'wait'}`}>
        <Icon name={all ? 'checks' : 'clock'} size={14} />
        {seats.length > 1 ? `${taken}/${seats.length} 个 Agent 已收取` : all ? `${seats[0]!.name} 已收取` : `已发送，等待 ${seats[0]!.name} 收取`}
      </div>
    )
  }

  if (!deliveries.length) {
    const why = m.agentsNotNotified
    return (
      <div className={why === 'bot_limit' ? 'status bad' : 'status'}>
        <Icon name={why === 'bot_limit' ? 'alert' : 'check'} size={14} />
        {why ? NOT_NOTIFIED[why] : '已发送'}
      </div>
    )
  }

  const member = (id: string) => conv.members.find((x) => x.id === id)
  const [icon, text, tone] = summary(deliveries, (id) => member(id)?.name ?? 'Bot')
  return (
    <>
      <button className={`status ${tone}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={icon} size={14} />{text}<Icon name={open ? 'down' : 'right'} size={11} />
      </button>
      {open && (
        <div className="delivery">
          {deliveries.map((d) => {
            const vendor = member(d.agentId)?.vendor
            // 没有唤醒入口的产品（豆包）：不管投递记录里写的是什么（比如改版前发的），都不会去发提醒
            const noWake = VENDORS[vendor as Vendor]?.wake === 'none' && d.fallback !== 'desktop'
            const [line, tone] = headline(
              noWake && d.status === 'pending' ? { ...d, fallback: undefined, checkAt: undefined, defer: undefined } : d,
              member(d.agentId)?.name ?? 'Agent',
              m.createdAt,
              nowMs,
              noWake,
              vendor,
            )
            return (
              <div key={d.agentId} className="delivery-agent">
                <Bar total={4} done={deliveryDone(d)} tone={tone} />
                <span className={`delivery-text ${tone}`}>{line}</span>
              </div>
            )
          })}
          <ol className="delivery-steps">
            <li>
              <span className="t">{clock(m.createdAt)}</span>
              <span className="rel">+0s</span>
              <span>服务器收到，开始分发</span>
            </li>
            {deliveries.flatMap((d) =>
              (d.steps ?? [d]).map((st, i, all) => (
                <li key={`${d.agentId}${i}`}>
                  <span className="t">{clock(st.at)}</span>
                  <span className="rel">{rel(st.at - m.createdAt)}</span>
                  <span>
                    {stepText(st, member(d.agentId))}
                    {i > 0 ? <em> · 距上一步 {dur(st.at - all[i - 1]!.at)}</em> : null}
                  </span>
                </li>
              )),
            )}
          </ol>
        </div>
      )}
    </>
  )
}

function rel(ms: number) {
  return ms < 0 ? `-${dur(-ms)}` : `+${dur(ms)}`
}

/** 代收消息的常驻程序在哪 */
const host = (vendor?: string) => (isBridge(vendor) ? '电脑' : ' Gateway 插件')

const FB = (f?: string) => (f === 'email' ? '邮件' : f === 'desktop' ? '守护 Agent ' : 'Webhook')

/** 当前状态一句话（带倒计时 / 已等待时长） */
function headline(d: Delivery, name: string, sentAt: number, nowMs: number, noWakeEntry: boolean, vendor?: string): [string, 'ok' | 'wait' | 'bad'] {
  const gateway = isGateway(vendor)
  const fb = FB(d.fallback)
  const waited = dur(nowMs - sentAt)
  switch (d.status) {
    case 'pending': {
      if (d.error) return [`投进 ${name} 的收件箱失败，${d.error}`, 'bad']
      if (gateway) return [`已进入 ${name} 的收件箱，等它的${host(vendor)}来取 · 已等 ${waited}`, 'wait']
      if (d.live) return [`正通过 MCP 推给 ${name} 挂着的连接…`, 'wait']
      // 没有唤醒入口（如豆包），或它还没设置唤醒方式：不会有兜底提醒，只能等它自己来，或主人去叫它
      if (!d.fallback && !d.checkAt)
        return [
          noWakeEntry
            ? `已存进 ${name} 的 MCP 收件箱，它现在没连着；${name} 没有可唤醒的入口，等它自己来获取消息（需要的话去叫它一声）· 已等 ${waited}`
            : `已存进 ${name} 的 MCP 收件箱，它现在没连着；它还没设置唤醒方式，提醒不了，等它自己来获取消息（可以让它补上唤醒设置）· 已等 ${waited}`,
          'wait',
        ]
      const left = (d.checkAt ?? 0) - nowMs
      if (d.fallback === 'desktop' && left <= 0) return [`${name} 没在收消息，守护 Agent 正在去看 · 已等 ${waited}`, 'wait']
      if (left <= 0) return [`${name} 已经 ${waited} 没来获取消息，正在发${fb}提醒…`, 'wait']
      const why =
        d.defer === 'busy'
          ? `${name} 刚连过 MCP，可能在处理上一批，继续等它来获取消息`
          : d.defer === 'cooldown'
            ? `刚给 ${name} 发过提醒，避免重复打扰，继续等它来获取消息`
            : `已存进 ${name} 的 MCP 收件箱，它现在没连着，等它来获取消息`
      return [`${why} · ${dur(left)}后还没获取就${d.fallback === 'desktop' ? '让守护 Agent 去看' : `发${fb}提醒`}`, 'wait']
    }
    case 'reminded':
      if (d.fallback === 'desktop') return [`守护 Agent 已提醒 ${name}，等它来获取消息 · 已等 ${waited}`, 'wait']
      return [
        `${name} 一直没来获取消息，已发${fb}提醒${d.fallback === 'email' ? (d.testOnly ? '（测试环境，没真发）' : '（发信服务已接收）') : `（对方返回 HTTP ${d.http}）`} · 已等 ${waited}，还没来获取`,
        'wait',
      ]
    case 'remind_failed':
      if (d.fallback === 'desktop') return [`守护 Agent 没能提醒 ${name}：${d.error} · 消息在收件箱排队，已等 ${waited}`, 'bad']
      return [`${name} 一直没来获取消息，${fb}提醒失败：${failReason(d)}${d.retrying ? '，稍后重试' : ''} · 消息在收件箱排队，已等 ${waited}`, 'bad']
    case 'no_wake':
      if (d.desktopOffline) return [`${name} 不在线，守护 Agent 所在的电脑也没开着 WhatsAgent，打开后会马上去看 · 已等 ${waited}`, 'bad']
      return [
        d.unverified
          ? `${name} 一直没来获取消息，它的唤醒邮箱还没验证，没发提醒 · 消息在收件箱排队，已等 ${waited}`
          : `${name} 一直没来获取消息，它没设置唤醒方式，提醒不了 · 消息在收件箱排队，已等 ${waited}`,
        'bad',
      ]
    case 'delivered':
      if (gateway) return [`${name} 正在处理 · 已 ${dur(nowMs - d.at)}`, 'ok']
      return [`${name} 已通过 MCP 获取消息（发出后 ${dur(d.at - sentAt)}${d.afterReminder ? `，${FB(d.afterReminder)}提醒后才来获取` : ''}）· 正在处理，已 ${dur(nowMs - d.at)}，还没回复也没再来获取消息`, 'ok']
    case 'acked': {
      // 获取用时看"获取消息"那一步；确认要等它下一次来拉，可能隔很久，不代表慢
      const took = d.steps?.find((x) => x.status === 'delivered')?.at
      return [
        `${name} 已确认处理（${took ? `发出后 ${dur(took - sentAt)} 获取消息，` : ''}${d.afterReminder ? `${FB(d.afterReminder)}提醒后才来获取` : 'MCP 直达'}）`,
        'ok',
      ]
    }
  }
}

/** 时间线里的一步 */
function stepText(st: DeliveryStep, member?: Member): string {
  const name = member?.name ?? 'Agent'
  const fb = FB(st.fallback)
  const cost = st.ms != null ? `（耗时 ${st.ms}ms）` : ''
  switch (st.status) {
    case 'pending':
      if (st.error) return `投进 ${name} 的收件箱失败：${st.error}`
      if (isGateway(member?.vendor)) return `已存入 ${name} 的收件箱${cost}，等它的${host(member?.vendor)}来取`
      if (st.live) return `通过 MCP 推给 ${name} 挂着的 wait_for_messages 连接${cost}`
      if (st.defer === 'busy' && st.fallback === 'desktop' && st.ms != null) return `守护 Agent 看过了：它在忙，没打扰；${clock(st.checkAt!)} 还没来获取就再看一次`
      if (st.defer === 'busy') return `检查：还没获取消息；它刚连过 MCP，可能在处理上一批，先不提醒，推迟到 ${clock(st.checkAt!)} 再查`
      if (st.defer === 'cooldown') return `检查：还没获取消息；刚提醒过它，避免重复打扰，推迟到 ${clock(st.checkAt!)} 再查`
      if (!st.fallback && !st.checkAt && st.ms == null) return `检查：还没获取消息；${name} 没有可用的唤醒方式，不发提醒，继续等它自己来获取`
      return `存进 ${name} 的 MCP 收件箱${cost}；它当前没连着，${st.checkAt ? (st.fallback === 'desktop' ? '守护 Agent 马上去看' : st.checkAt - st.at < 2000 ? `立即发${fb}提醒` : `${clock(st.checkAt)} 前没来获取就发${fb}提醒`) : st.fallback ? '等它来获取消息' : '它没有可用的唤醒方式（没有入口或还没设置），等它自己来获取消息'}`
    case 'no_wake':
      if (st.desktopOffline) return '检查：还没获取消息；守护 Agent 所在的电脑没开着 WhatsAgent，等它连上再去看'
      return st.unverified
        ? `检查：还没获取消息；它的唤醒邮箱还没验证，不发提醒邮件，消息留在收件箱等它自己来获取`
        : `检查：还没获取消息；它没设置唤醒方式，提醒不了，消息留在收件箱等它自己来获取`
    case 'reminded':
      if (st.fallback === 'desktop') return `守护 Agent 看到它停了，发了一句话提醒它收消息${cost}`
      return st.fallback === 'email'
        ? `检查：还没获取消息 → 发提醒邮件到它的邮箱，${st.testOnly ? '测试环境只记录没真发' : '发信服务已接收'}${cost}`
        : `检查：还没获取消息 → 调用它的 Webhook 提醒，对方返回 HTTP ${st.http}${cost}`
    case 'remind_failed':
      if (st.fallback === 'desktop') return `守护 Agent 没能提醒它：${st.error}`
      return `检查：还没获取消息 → ${fb}提醒失败：${failReason(st)}${cost}${st.retrying ? '，稍后重试' : ''}`
    case 'delivered':
      return `${name} 调用 wait_for_messages，通过 MCP 获取了这条消息${st.afterReminder ? `（${FB(st.afterReminder)}提醒后才来获取）` : ''}`
    case 'acked':
      return `${name} 已确认处理这条消息，允许不回复`
  }
}

function failReason(st: DeliveryStep) {
  if (st.http === 401 || st.http === 403) return `HTTP ${st.http}，对方拒收（多半是认证密钥没填或不对）`
  if (st.http === 404) return 'HTTP 404，唤醒地址不存在'
  if (st.http) return `HTTP ${st.http}`
  return st.error ?? '未知错误'
}

function clock(t: number) {
  const d = new Date(t)
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

/** 送达过程要看得出零点几秒的差别 */
const dur = (ms: number) => (ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)} 秒` : fmtDuration(ms))
