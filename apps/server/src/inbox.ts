import type { Delivery, DeliveryStatus, DeliveryStep } from '@agent-im/protocol'
import { DAY, now, type App } from './app.ts'
import { getMembers, humansOf, isOnline, json, type Tx } from './db.ts'

/** 积压太久的消息不再投递：Agent 隔很久才上线时，不该再去执行一周前的要求 */
export const INBOX_TTL = 7 * DAY
const PAGE = 50

/** 收件箱里还没确认、也没过期的 */
export const PENDING = `acked_at IS NULL AND created_at > (extract(epoch FROM now()) * 1000)::bigint - ${INBOX_TTL}`

export const inboxKey = (agentId: string) => `agent:${agentId}`

export interface InboxItem {
  id: number
  conversationId: string
  seq: number
  mentioned: boolean
  /** 之前已经交给过它（没确认，或者同时有两个实例在收） */
  redelivered: boolean
}

// ---------------- 送达状态 ----------------

const RANK: Record<DeliveryStatus, number> = { pending: 0, no_wake: 1, remind_failed: 2, reminded: 3, delivered: 4, acked: 5 }

export interface DeliveryRow {
  id: number
  conversation_id: string
  seq: number
  agent_id: string
  steps: DeliveryStep[]
}

export const toDelivery = (r: Pick<DeliveryRow, 'agent_id' | 'steps'>): Delivery => ({ ...r.steps.at(-1)!, agentId: r.agent_id, steps: r.steps })

/** 给这些投递各记一步，并推给会话里的人类。状态只往前推进，迟到的旧事件不会把它改回去。 */
export async function addStep(app: App, tx: Tx, ids: number[], update: Omit<DeliveryStep, 'at'>) {
  if (!ids.length) return
  const rows = await tx.query<DeliveryRow>(
    'SELECT id, conversation_id, seq, agent_id, steps FROM deliveries WHERE id = ANY($1) ORDER BY id FOR UPDATE',
    [ids],
  )
  const final = update.status === 'delivered' || update.status === 'acked'
  const changed = rows.filter((r) => {
    const last = r.steps.at(-1)!
    // 守护 Agent 提醒了它却没来，是等过之后才知道的，要能从「已提醒」改成「没成功」
    const unanswered = last.status === 'reminded' && update.status === 'remind_failed' && update.fallback === 'desktop'
    if ((RANK[last.status] > RANK[update.status] && !unanswered) || (final && last.status === update.status)) return false
    const step: DeliveryStep = { ...update, at: now() }
    // 记下它是不是靠提醒才来取的
    const via = last.afterReminder ?? (last.status === 'reminded' ? last.fallback : undefined)
    if (final && via) step.afterReminder = via
    r.steps = [...r.steps, step].slice(-30)
    return true
  })
  if (!changed.length) return
  await tx.run(
    'UPDATE deliveries d SET steps = v.steps FROM unnest($1::bigint[], $2::jsonb[]) AS v(id, steps) WHERE d.id = v.id',
    [changed.map((r) => r.id), changed.map((r) => json(r.steps))],
  )
  const members = await getMembers(tx, ...new Set(changed.map((r) => r.conversation_id)))
  tx.after(() => {
    for (const r of changed) {
      const humans = humansOf(members.filter((m) => m.conversationId === r.conversation_id))
      app.live.push(humans, { type: 'delivery', conversationId: r.conversation_id, seq: r.seq, delivery: toDelivery(r) })
    }
  })
}

// ---------------- 收消息 ----------------

type AckTarget =
  | { cursor: number }
  | { conversationId: string; seq?: number }

/**
 * 确认收到。只确认真正交给过它的：游标靠后的消息可能先提交，靠前的那条还没交出去，不能一起确认掉。
 * 常驻插件并行处理多个会话，按会话和序号逐条确认。
 */
export async function ack(app: App, tx: Tx, agentId: string, target: AckTarget): Promise<number> {
  const byCursor = 'cursor' in target
  const rows = await tx.query<{ id: number }>(
    `SELECT id FROM deliveries WHERE agent_id = $1 AND acked_at IS NULL AND delivered_at IS NOT NULL AND
       ${byCursor ? 'id <= $2' : 'conversation_id = $2 AND ($3::int IS NULL OR seq = $3)'} ORDER BY id FOR UPDATE`,
    byCursor ? [agentId, target.cursor] : [agentId, target.conversationId, target.seq ?? null],
  )
  const ids = rows.map((r) => r.id)
  if (!ids.length) return 0
  await tx.run('UPDATE deliveries SET acked_at = $2 WHERE id = ANY($1)', [ids, now()])
  await addStep(app, tx, ids, { status: 'acked' })
  return ids.length
}

/** 取出待处理的消息并标记为已交付。加了行锁：两个实例同时来取，只有一个会看到 redelivered=false。 */
async function take(app: App, agentId: string, gateway: boolean, busy: string[]): Promise<InboxItem[]> {
  return app.db.tx(async (tx) => {
    const rows = await tx.query(
      gateway
        ? // 常驻插件：每个会话只给最早的一条，正在处理的会话先不给，保证同一会话里按顺序来
          `SELECT d.* FROM deliveries d WHERE id IN (
             SELECT min(id) FROM deliveries WHERE agent_id = $1 AND ${PENDING} AND conversation_id <> ALL($2) GROUP BY conversation_id
           ) ORDER BY id LIMIT ${PAGE} FOR UPDATE`
        : // 没交付过的优先：积压超过一页时，旧的没确认也不会挡住新的
          `SELECT * FROM deliveries WHERE agent_id = $1 AND ${PENDING} ORDER BY delivered_at IS NOT NULL, id LIMIT ${PAGE} FOR UPDATE`,
      gateway ? [agentId, busy] : [agentId],
    )
    if (!rows.length) return []
    const ids = rows.map((r) => r.id)
    await tx.run('UPDATE deliveries SET delivered_at = coalesce(delivered_at, $2) WHERE id = ANY($1)', [ids, now()])
    await addStep(app, tx, ids, { status: 'delivered' })
    return rows
      .map((r) => ({
        id: r.id,
        conversationId: r.conversation_id,
        seq: r.seq,
        mentioned: r.steps[0].mentioned === true,
        redelivered: r.delivered_at !== null,
      }))
      .sort((a, b) => a.id - b.id)
  })
}

export interface PullOptions {
  timeoutMs: number
  /** 收件箱空了就结束这一轮（事件驱动的 Agent），不再算在线，下一条消息立即唤醒它 */
  exitOnEmpty?: boolean
  /** 常驻插件：正在处理的会话 */
  gateway?: { busy: string[] }
  /** 除了新消息，还有没有别的事要它马上知道（比如主人点了停止） */
  interrupted?: () => Promise<boolean>
  signal?: AbortSignal
}

/** 长轮询：有消息立即返回，没有就最多等 timeoutMs */
export async function pull(app: App, agentId: string, opts: PullOptions): Promise<InboxItem[]> {
  const listener = app.live.listen(inboxKey(agentId))
  try {
    const touch = (at: number) => app.db.run('UPDATE agents SET last_poll_at = $2, waking_until = 0 WHERE id = $1', [agentId, at])
    if (await cameOnline(app, agentId)) await announce(app, agentId, true)
    await touch(now())
    const deadline = now() + opts.timeoutMs
    let items: InboxItem[] = []
    // 对方已经断开就不要再取，否则这些消息会被记成"已交付"却没人收到
    while (!opts.signal?.aborted) {
      items = await take(app, agentId, !!opts.gateway, opts.gateway?.busy ?? [])
      if (items.length || now() >= deadline || app.live.stopped || (await opts.interrupted?.())) break
      await listener.wait(deadline - now(), opts.signal)
    }
    // 常驻插件断开时，可能同时说了要下线，不能再记成刚收过
    if (!(opts.gateway && opts.signal?.aborted)) await touch(opts.exitOnEmpty && !items.length ? 0 : now())
    return items
  } finally {
    listener.close()
  }
}

async function cameOnline(app: App, agentId: string) {
  const row = await app.db.one('SELECT last_poll_at FROM agents WHERE id = $1', [agentId])
  return !!row && !isOnline(false, row.last_poll_at)
}

/** 它自己说要下线了，不用等宽限时间过去。断网、崩溃时来不及说，由定时任务发现 */
export async function goOffline(app: App, agentId: string) {
  await app.db.run('UPDATE agents SET last_poll_at = 0 WHERE id = $1', [agentId])
  await announce(app, agentId, false)
}

/** 上线或下线了，告诉和它同在一个会话里的人 */
export async function announce(app: App, agentId: string, online: boolean) {
  const rows = await app.db.query(
    `SELECT DISTINCT h.member_id AS id FROM members m JOIN members h ON h.conversation_id = m.conversation_id AND h.member_kind = 'human' WHERE m.member_id = $1`,
    [agentId],
  )
  app.live.push(rows.map((r) => r.id), { type: 'presence', agentId, online })
}
