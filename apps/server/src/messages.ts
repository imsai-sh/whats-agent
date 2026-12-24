import { isBridge, isFromOutsider, mentionedIn, type Card, type DeliveryStep, type MemberKind, type MessageBody, type StoredMessage, type SystemEvent } from '@agent-im/protocol'
import { askGuest } from './access.ts'
import { HttpError, now, type App } from './app.ts'
import { getMembers, humansOf, json, type ConversationRow, type MemberRow, type Sql, type Tx } from './db.ts'
import { FLOOR_DEPTH, followUpTarget, type Turn } from './floor.ts'
import { MAX_MEETING_MESSAGES, MEETING_TTL } from './meetings.ts'
import { INBOX_TTL, inboxKey, toDelivery, type DeliveryRow } from './inbox.ts'
import { pushMessage } from './push.ts'
import { checkNotBlocked } from './safety.ts'
import { scheduleWake, WAKE_KEY } from './wake.ts'

export interface NewMessage {
  id: string
  conversationId: string
  senderId: string
  senderKind: MemberKind | 'system'
  mentions?: string[]
  body?: MessageBody
  card?: Card
  system?: SystemEvent
  /** 指定只通知哪些 Agent，不按群的通知规则来 */
  notify?: string[]
}

const COLUMNS = `m.*, coalesce((SELECT json_agg(json_build_object('agent_id', d.agent_id, 'steps', d.steps) ORDER BY d.id)
  FROM deliveries d WHERE d.conversation_id = m.conversation_id AND d.seq = m.seq), '[]') AS deliveries`

function toMessage(r: Record<string, any>): StoredMessage {
  return {
    seq: r.seq,
    id: r.id,
    conversationId: r.conversation_id,
    senderId: r.sender_id,
    senderKind: r.sender_kind,
    mentions: r.mentions,
    ...(r.body ? { body: r.body } : {}),
    ...(r.card ? { card: r.card } : {}),
    ...(r.system ? { system: r.system } : {}),
    ...(r.follow_up_to ? { followUpTo: r.follow_up_to } : {}),
    ...(r.for_guest ? { forGuest: true } : {}),
    ...(r.agents_not_notified ? { agentsNotNotified: r.agents_not_notified } : {}),
    ...(r.deliveries?.length ? { deliveries: r.deliveries.map(toDelivery) } : {}),
    createdAt: r.created_at,
  }
}

/**
 * 发一条消息。消息本身、各 Agent 收件箱里的投递、要不要唤醒，都在同一个事务里写好：
 * 要么全有，要么全没有，进程随时重启都不会出现"消息发出去了但没人被通知"。
 */
export async function append(app: App, tx: Tx, input: NewMessage): Promise<StoredMessage> {
  // 锁住会话：同一会话里的消息排队分配序号
  const conv = await tx.one<ConversationRow>('SELECT * FROM conversations WHERE id = $1 FOR UPDATE', [input.conversationId])
  if (!conv) throw new HttpError(404, 'not_found', '会话不存在')

  // 重试同一条消息：返回原来那条，不重复发
  const dup = await tx.one(`SELECT ${COLUMNS} FROM messages m WHERE id = $1`, [input.id])
  if (dup) {
    if (dup.conversation_id === conv.id && dup.sender_id === input.senderId) return toMessage(dup)
    throw new HttpError(409, 'duplicate_id', '消息 ID 已被使用')
  }

  const members = await getMembers(tx, conv.id)
  const sender = members.find((m) => m.id === input.senderId)
  if (input.senderKind !== 'system' && !sender) throw new HttpError(403, 'not_member', '你不是这个会话的成员')
  if (!input.system && conv.kind === 'direct' && members.some((m) => m.vendor === 'orca' && !m.wakeReady)) {
    throw new HttpError(409, 'agent_not_ready', '它还没配置好唤醒地址，暂时不能聊天')
  }

  if (input.senderKind === 'human' && conv.kind === 'direct') {
    const other = members.find((m) => m.kind === 'human' && m.id !== input.senderId)
    if (other) await checkNotBlocked(tx, input.senderId, other.id)
  }

  if (conv.kind === 'meeting' && !input.system) {
    if (conv.ended_at) throw new HttpError(409, 'meeting_ended', '会议已经结束')
    if (conv.last_seq >= MAX_MEETING_MESSAGES) throw new HttpError(409, 'meeting_limit', `会议最多 ${MAX_MEETING_MESSAGES} 条消息，已经用完了，请重新开一个会`)
  }

  // Agent 之间一直聊不停会空耗额度：到上限就停下来等人类发言。
  // Bridge 不受这个限制，否则主人会收不到干完活的结果；它们互相叫的次数在 route 里单独限制。
  const agents = members.filter((m) => m.kind === 'agent' && !m.seat)
  const chatty = input.senderKind === 'agent' && !!input.body && agents.length > 1 && !isBridge(sender!.vendor)
  if (chatty && conv.bot_rounds >= app.config.botRoundLimit) {
    throw new HttpError(409, 'bot_round_limit', `Agent 之间已连续对话 ${app.config.botRoundLimit} 条，请等人类发言后再继续`)
  }
  const rounds = input.senderKind === 'human' ? 0 : conv.bot_rounds + (chatty ? 1 : 0)
  const reachedLimit = chatty && rounds >= app.config.botRoundLimit

  const message: StoredMessage = {
    seq: conv.last_seq + 1,
    id: input.id,
    conversationId: conv.id,
    senderId: input.senderId,
    senderKind: input.senderKind,
    mentions: [...new Set(input.mentions)].filter((id) => id !== input.senderId && members.some((m) => m.id === id)),
    ...(input.body ? { body: input.body } : {}),
    ...(input.card ? { card: input.card } : {}),
    ...(input.system ? { system: input.system } : {}),
    ...(input.body && isBridge(sender?.vendor) && (await answeringGuest(tx, conv.id, members, sender!)) ? { forGuest: true } : {}),
    createdAt: now(),
  }

  const { targets, asks, callLimit, ...routing } = await route(tx, conv, members, message, input.notify, reachedLimit, Math.min(MAX_CALLS, app.config.botRoundLimit))
  Object.assign(message, routing)
  await tx.run(
    `INSERT INTO messages (conversation_id, seq, id, sender_id, sender_kind, mentions, body, card, system, follow_up_to, agents_not_notified, created_at, for_guest)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      conv.id, message.seq, message.id, message.senderId, message.senderKind, message.mentions, json(message.body), json(message.card),
      json(message.system), message.followUpTo, message.agentsNotNotified, message.createdAt, !!message.forGuest,
    ],
  )
  await tx.run('UPDATE conversations SET last_seq = $2, last_at = $3, bot_rounds = $4, expires_at = $5 WHERE id = $1', [
    conv.id, message.seq, message.createdAt, rounds, conv.kind === 'meeting' ? message.createdAt + MEETING_TTL : null,
  ])
  if (input.senderKind === 'human') await markRead(app, tx, conv.id, input.senderId, message.seq)

  if (targets.length) message.deliveries = await deliver(app, tx, message, targets)
  tx.after(() => {
    app.live.push(humansOf(members), { type: 'message', conversationId: conv.id, message })
    pushMessage(app, conv, members, message)
    // 参会的 Agent 不走收件箱，正在等消息的直接叫醒
    for (const m of members) if (m.seat && m.id !== input.senderId) app.live.fire(inboxKey(m.id))
  })

  for (const a of asks) await askGuest(app, tx, members, a, message)

  const limit = callLimit ?? (reachedLimit ? app.config.botRoundLimit : 0)
  if (limit) {
    await append(app, tx, {
      id: `${message.id}_limit`,
      conversationId: conv.id,
      senderId: 'system',
      senderKind: 'system',
      system: { type: 'bot_round_limit', limit },
    })
  }
  return message
}

/**
 * 本机的 Agent 正在处理的那条是不是外人的事。由服务端看它手上还没确认的消息，不靠它自己说：
 * 外人可以哄它在回答里 @ 主人的别的 Agent，那个 Agent 会以为是主人的意思。一个转一个也一样。
 */
async function answeringGuest(tx: Tx, conversationId: string, members: MemberRow[], agent: MemberRow): Promise<boolean> {
  const doing = await tx.query(
    `SELECT m.sender_id, m.for_guest FROM deliveries d JOIN messages m ON m.conversation_id = d.conversation_id AND m.seq = d.seq
      WHERE d.agent_id = $1 AND d.conversation_id = $2 AND d.delivered_at IS NOT NULL AND d.acked_at IS NULL AND m.sender_kind <> 'system'`,
    [agent.id, conversationId],
  )
  return doing.some((m) => isFromOutsider({ forGuest: m.for_guest }, members.find((x) => x.id === m.sender_id) ?? { id: m.sender_id }, agent))
}

/** 同一个主人的本机 Agent 可以互相 @ 着配合。云端的 Agent 谁的话都听得到，不能这样叫 */
type Who = Pick<MemberRow, 'id' | 'vendor' | 'ownerId'>
export const calls = (from: Who | undefined, mentions: string[], to: Who) =>
  !!from && isBridge(from.vendor) && isBridge(to.vendor) && from.id !== to.id && from.ownerId === to.ownerId && mentions.includes(to.id)

/** 没人说话时，Agent 最多叫本机 Agent 多少次。每叫一次都要跑一轮，不能没完没了 */
const MAX_CALLS = 10

const callsSoFar = async (tx: Tx, conversationId: string, bridges: string[]): Promise<number> =>
  (await tx.one(
    `SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND sender_kind = 'agent' AND mentions && $2
      AND seq > coalesce((SELECT max(seq) FROM messages WHERE conversation_id = $1 AND sender_kind = 'human'), 0)`,
    [conversationId, bridges],
  ))!.n

/** 决定这条消息通知哪些 Agent、要先问谁的主人；一个都不通知时说明原因，让发送方知道不是卡住了 */
async function route(tx: Tx, conv: ConversationRow, members: MemberRow[], message: StoredMessage, notify: string[] | undefined, reachedLimit: boolean, maxCalls: number) {
  const agents = members.filter((m) => m.kind === 'agent' && !m.seat && m.id !== message.senderId && (m.vendor !== 'orca' || m.wakeReady))
  // 卡片是给人看的进度和选择，不去打扰别的 Agent
  if (!agents.length || message.card) return { targets: [], asks: [] }
  if (message.system) return { targets: agents.filter((a) => notify?.includes(a.id) && !isBridge(a.vendor)), asks: [] }

  const sender = members.find((m) => m.id === message.senderId)
  const outside = (a: MemberRow) => isFromOutsider(message, sender, a)
  // 为了找某个 Bot 开的群（见 conversations.ts），没点名就是对它说的
  const host = conv.kind === 'group' && conv.notify_mode === 'all' && message.senderKind === 'human' && !message.mentions.length && conv.direct_key?.split(':')
  let followUpTo = host ? agents.find((a) => host.includes(a.id))?.id : undefined
  // 不用 @ 的群里，没点名就是对大家说的，不用猜
  if (conv.kind === 'group' && conv.notify_mode === 'mention' && message.senderKind === 'human' && !message.mentions.length) {
    const recent = await tx.query(
      "SELECT sender_id, sender_kind, mentions, created_at FROM messages WHERE conversation_id = $1 AND sender_kind <> 'system' ORDER BY seq DESC LIMIT $2",
      [conv.id, FLOOR_DEPTH],
    )
    const turns: Turn[] = recent.map((r) => ({ senderId: r.sender_id, senderKind: r.sender_kind, mentions: r.mentions, createdAt: r.created_at }))
    const target = agents.find((a) => a.id === followUpTarget(message.senderId, message.createdAt, turns, (id) => agents.some((x) => x.id === id)))
    if (target && (!outside(target) || target.access === 'all')) followUpTo = target.id
  }

  const addressed = (a: MemberRow) => conv.kind === 'direct' || message.mentions.includes(a.id) || followUpTo === a.id
  const toEveryone = conv.kind === 'group' && message.senderKind === 'human' && conv.notify_mode === 'all' && !message.mentions.length
  const called = (a: MemberRow) => message.senderKind === 'agent' && isBridge(a.vendor) && message.mentions.includes(a.id)
  // 主人点了名，没被点到的 Bridge 就不送：它收到就会动手，不像别的 Agent 可以只看着。外人的话更要点名才送
  const wants = (a: MemberRow) => {
    if (outside(a) && a.access !== 'all') return false
    if (!isBridge(a.vendor)) return addressed(a) || conv.notify_mode === 'all'
    return addressed(a) || (toEveryone && !outside(a))
  }
  // 要在群里请主人点头，主人不在就没法问
  const asksOwner = (a: MemberRow) => a.access === 'ask' && members.some((m) => m.id === a.ownerId)
  const wanted = agents.filter(wants)
  const asking = agents.filter((a) => outside(a) && asksOwner(a) && (message.mentions.includes(a.id) || followUpTo === a.id))
  // Agent 叫本机 Agent：次数用完就不再送，消息照发，等人说话
  const bridges = members.filter((m) => isBridge(m.vendor)).map((m) => m.id)
  const callLimit = [...wanted, ...asking].some(called) && (await callsSoFar(tx, conv.id, bridges)) >= maxCalls ? maxCalls : undefined
  const stopped = (a: MemberRow) => reachedLimit || (!!callLimit && called(a))
  const targets = wanted.filter((a) => !stopped(a))
  const asks = asking.filter((a) => !stopped(a))
  const routed = { targets, asks, ...(callLimit ? { callLimit } : {}), ...(followUpTo ? { followUpTo } : {}) }
  if (targets.length || asks.length) return routed
  const blocked = agents.some((a) => outside(a) && (addressed(a) || toEveryone) && a.access !== 'all' && !asksOwner(a))
  const agentsNotNotified = wanted.length || asking.length ? 'bot_limit' : blocked ? 'owner_only' : 'no_mention'
  return { ...routed, agentsNotNotified } as const
}

/** 放进各 Agent 的收件箱。正挂着长轮询的马上就会取走，其余的同时排好唤醒 */
async function deliver(app: App, tx: Tx, message: StoredMessage, targets: MemberRow[], approved = false) {
  const at = message.createdAt
  // 固定顺序加锁，两个群同时给同一批 Agent 发消息时不会互相等死
  const rows = targets.sort((a, b) => (a.id < b.id ? -1 : 1)).map((t) => {
    const live = app.live.waiting(inboxKey(t.id))
    const checkAt = t.wakeReady ? at + (live ? LIVE_CHECK : app.config.wakeDelayMs) : undefined
    const step: DeliveryStep = {
      status: 'pending',
      at,
      ...(message.mentions.includes(t.id) ? { mentioned: true } : {}),
      ...(approved ? { approved } : {}),
      ...(live ? { live } : checkAt ? { checkAt } : {}),
      ...(checkAt ? { fallback: t.wakeVia } : {}),
    }
    return { agent_id: t.id, steps: [step], checkAt }
  })
  await tx.run(
    `INSERT INTO deliveries (conversation_id, seq, agent_id, steps, created_at)
     SELECT $1, $2, t.agent_id, t.steps, $5 FROM unnest($3::text[], $4::jsonb[]) AS t(agent_id, steps)`,
    [message.conversationId, message.seq, rows.map((r) => r.agent_id), rows.map((r) => json(r.steps)), at],
  )
  for (const r of rows) if (r.checkAt) await scheduleWake(tx, r.agent_id, r.checkAt)
  tx.after(() => {
    for (const r of rows) app.live.fire(inboxKey(r.agent_id))
    app.live.fire(WAKE_KEY)
  })
  return rows.map((r) => toDelivery(r as unknown as DeliveryRow))
}

/** 把一条已有的消息放进某个 Agent 的收件箱（比如主人对它的请求做了决定）。approved：是外人发的，主人点了头 */
export async function notifyAgent(app: App, tx: Tx, conversationId: string, seq: number, agentId: string, approved = false) {
  const members = await getMembers(tx, conversationId)
  const target = members.find((m) => m.id === agentId)
  const [message] = await getMany(tx, [{ conversationId, seq }])
  if (!target || !message) return
  const at = now()
  let delivery = message.deliveries?.find((d) => d.agentId === agentId)
  if (!delivery) [delivery] = await deliver(app, tx, { ...message, createdAt: at }, [target], approved)
  else if (approved) {
    // 之前交给过它，它说要主人点头才能做：重新放回收件箱
    const row = await tx.one<DeliveryRow & Record<string, unknown>>(
      `UPDATE deliveries SET acked_at = NULL, delivered_at = NULL, created_at = $4, steps = steps || $5::jsonb
        WHERE conversation_id = $1 AND seq = $2 AND agent_id = $3 RETURNING *`,
      [conversationId, seq, agentId, at, json([{ status: 'pending', at, approved } satisfies DeliveryStep])],
    )
    delivery = toDelivery(row!)
    tx.after(() => app.live.fire(inboxKey(agentId)))
  } else return
  tx.after(() => app.live.push(humansOf(members), { type: 'delivery', conversationId, seq, delivery: delivery! }))
}

/**
 * 主人批准之前，请它来的人已经把话说了：进群后补给它，不用再说一遍。
 * 为了找它开的群，补最新的一句，再早的它能从聊天记录里看到；一起建的群，补开头那句。中途拉进来的不补，那些话不是对它说的。
 */
export async function catchUp(app: App, tx: Tx, conversationId: string, agentId: string, requesterId: string, since: number) {
  const conv = (await tx.one<ConversationRow>('SELECT * FROM conversations WHERE id = $1 FOR UPDATE', [conversationId]))!
  const own = !!conv.direct_key?.split(':').includes(agentId)
  const line = await tx.one<{ seq: number; sender_id: string; created_at: number }>(
    `SELECT seq, sender_id, created_at FROM messages WHERE conversation_id = $1 AND sender_kind = 'human' AND body IS NOT NULL
      AND (NOT $2 OR (sender_id = $3 AND mentions = '{}')) ORDER BY CASE WHEN $2 THEN -seq ELSE seq END LIMIT 1`,
    [conversationId, own, requesterId],
  )
  if (!line || line.sender_id !== requesterId || line.created_at < Math.max(since, now() - INBOX_TTL)) return
  const members = await getMembers(tx, conversationId)
  const me = members.find((m) => m.id === agentId)
  const [message] = await getMany(tx, [{ conversationId, seq: line.seq }])
  if (!me || !message?.body) return
  // 那时它还不在群里，@ 了也没算上，所以看正文。点的是别人，或者群里要 @ 才收，就不是对它说的
  const named = mentionedIn(message.body.text, members)
  if (!own && !named.includes(agentId) && (named.length || conv.notify_mode === 'mention')) return
  // 算作点了它的名：只听主人的会照常提示没收到，主人可以在那条消息下面放行
  message.mentions = [...message.mentions, agentId]
  await tx.run('UPDATE messages SET mentions = $3 WHERE conversation_id = $1 AND seq = $2', [conversationId, line.seq, message.mentions])
  if (me.access === 'all') await notifyAgent(app, tx, conversationId, line.seq, agentId)
  else if (me.access === 'ask' && members.some((m) => m.id === me.ownerId)) await askGuest(app, tx, members, me, message)
  else tx.after(() => app.live.push(humansOf(members), { type: 'message', conversationId, message }))
}

/** 对方看着在线，但那条连接可能已经断了我们还不知道：过一会儿还没取走，照样唤醒 */
const LIVE_CHECK = 10_000

export async function markRead(app: App, tx: Tx, conversationId: string, userId: string, seq: number) {
  const changed = await tx.run('UPDATE members SET read_seq = $3 WHERE conversation_id = $1 AND member_id = $2 AND read_seq < $3', [conversationId, userId, seq])
  if (changed) tx.after(() => app.live.push([userId], { type: 'read', conversationId, seq }))
}

/** 更新卡片内容并实时推给群里的人 */
export async function updateCard(app: App, tx: Tx, conversationId: string, seq: number, card: Card) {
  await tx.run('UPDATE messages SET card = $3 WHERE conversation_id = $1 AND seq = $2', [conversationId, seq, json(card)])
  const humans = humansOf(await getMembers(tx, conversationId))
  tx.after(() => app.live.push(humans, { type: 'card', conversationId, seq, card }))
}

export async function history(sql: Sql, conversationId: string, opts: { before?: number; after?: number; limit?: number } = {}): Promise<StoredMessage[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const forward = opts.after !== undefined
  const rows = await sql.query(
    `SELECT ${COLUMNS} FROM messages m WHERE conversation_id = $1 AND seq ${forward ? '>' : '<'} $2 ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT $3`,
    [conversationId, forward ? opts.after : (opts.before ?? 2 ** 31 - 1), limit],
  )
  return (forward ? rows : rows.reverse()).map(toMessage)
}

/** 会话里 before 之前、还没结束的卡片：等主人决定的，和还在做的任务。群里聊得热闹时，它们早就翻到前面去了 */
export async function openCardsBefore(sql: Sql, conversationId: string, before: number): Promise<StoredMessage[]> {
  const rows = await sql.query(
    `SELECT ${COLUMNS} FROM messages m
      WHERE conversation_id = $1 AND seq < $2 AND card IS NOT NULL AND card->>'status' IN ('pending', 'running', 'waiting')
        AND sender_id IN (SELECT member_id FROM members WHERE conversation_id = $1)
      ORDER BY seq DESC LIMIT 50`,
    [conversationId, before],
  )
  return rows.reverse().map(toMessage)
}

/** 一次取多个会话里的指定消息，返回顺序和传入的一致 */
export async function getMany(sql: Sql, refs: { conversationId: string; seq: number }[]): Promise<(StoredMessage | undefined)[]> {
  if (!refs.length) return []
  const rows = await sql.query(
    `SELECT ${COLUMNS} FROM messages m JOIN unnest($1::text[], $2::int[]) AS r(cid, s) ON m.conversation_id = r.cid AND m.seq = r.s`,
    [refs.map((r) => r.conversationId), refs.map((r) => r.seq)],
  )
  const byRef = new Map(rows.map((r) => [`${r.conversation_id}:${r.seq}`, toMessage(r)]))
  return refs.map((r) => byRef.get(`${r.conversationId}:${r.seq}`))
}
