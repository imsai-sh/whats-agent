import { redact, taskEnded, VENDORS, type Card, type DecisionCard, type DecisionOption, type MessageBody, type TaskCard, type TaskStep, type Vendor } from '@agent-im/protocol'
import { HttpError, now, type App } from './app.ts'
import { getMembers, type AgentRow, type Sql, type Tx } from './db.ts'
import { sha256 } from './hash.ts'
import { inboxKey } from './inbox.ts'
import { answerGuest } from './access.ts'
import { append, notifyAgent, updateCard, type NewMessage } from './messages.ts'

/**
 * 卡片：Agent 发的、之后还会变的消息。
 * - 任务卡片：正在做什么、做到哪一步。主人可以点停止。
 * - 决策卡片：请主人拿主意（比如批准一条命令）。只有这个 Agent 的主人能选，选完就不能改。
 */

const MAX_STEPS = 40
export const clip = (s: unknown, max: number) => {
  const text = redact(String(s ?? '').trim())
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

/** 同一个 Agent 在同一个会话里用同一个 key，指的就是同一条消息，重试不会发出两条 */
export const messageIdFor = (agentId: string, conversationId: string, key: string) => 'm_' + sha256(JSON.stringify([agentId, conversationId, key]))
export const cardId = (agentId: string, conversationId: string, key: string) => messageIdFor(agentId, conversationId, `card:${key}`)
const decisionKey = (messageId: string) => `decision:${messageId}`

export interface CardRow<C extends Card> {
  id: string
  conversation_id: string
  seq: number
  sender_id: string
  card: C
}

const lockCard = <C extends Card>(tx: Tx, id: string) =>
  tx.one<CardRow<C>>('SELECT id, conversation_id, seq, sender_id, card FROM messages WHERE id = $1 FOR UPDATE', [id])

const lockCardAt = <C extends Card>(tx: Tx, conversationId: string, seq: number) =>
  tx.one<CardRow<C>>('SELECT id, conversation_id, seq, sender_id, card FROM messages WHERE conversation_id = $1 AND seq = $2 FOR UPDATE', [conversationId, seq])

// ---------------- 任务 ----------------

export interface TaskInput {
  title: string
  echo?: boolean
  status: TaskCard['status']
  steps: TaskStep[]
  note?: string
  /** 从头再来（比如 Bridge 重启后重做没完成的任务）：清掉之前的进度和没答复的请求 */
  restart?: boolean
}

const cleanSteps = (steps: TaskStep[]) =>
  steps.slice(-MAX_STEPS).map((s) => ({
    id: clip(s.id, 80),
    label: clip(s.label, 200),
    status: s.status,
    ...(s.detail ? { detail: clip(s.detail, 4000) } : {}),
  }))

/**
 * 发任务的结果：回答取代任务卡片，两件事在同一个事务里。
 * 回答是一条新消息，不是改写卡片那条：这样排在最新的位置，未读、通知、别的 Agent 看聊天记录都照常。
 */
export async function answerTask(app: App, tx: Tx, agent: AgentRow, key: string, steps: TaskStep[] | undefined, input: NewMessage & { body: MessageBody }) {
  const row = await lockCard<TaskCard>(tx, cardId(agent.id, input.conversationId, key))
  if (row?.card.type !== 'task') return append(app, tx, input)
  const endedAt = row.card.endedAt ?? now()
  const done = (steps ? cleanSteps(steps) : row.card.steps).map((s) => (s.status === 'running' ? { ...s, status: 'done' as const } : s))
  const sent = await append(app, tx, { ...input, body: { ...input.body, task: { seq: row.seq, steps: done, startedAt: row.card.startedAt, endedAt } } })
  if (!taskEnded(row.card)) {
    const { stopRequested: _s, note: _n, ...card } = row.card
    await updateCard(app, tx, input.conversationId, row.seq, { ...card, status: 'done', steps: done, endedAt, updatedAt: now() })
    await cancelDecisions(app, tx, agent.id, input.conversationId)
  }
  return sent
}

/** 新建或更新任务卡片。每次都传完整内容，重复或晚到的请求不会把进度弄乱 */
export async function putTask(app: App, agent: AgentRow, conversationId: string, key: string, input: TaskInput) {
  const id = cardId(agent.id, conversationId, key)
  return app.db.tx(async (tx) => {
    const row = await lockCard<TaskCard>(tx, id)
    const prev = row?.card
    const ongoing = prev && !taskEnded(prev) && !input.restart
    const card: TaskCard = {
      type: 'task',
      title: clip(input.title, 120) || '任务',
      ...(input.echo ? { echo: true } : {}),
      status: input.status,
      steps: cleanSteps(input.steps),
      ...(input.note ? { note: clip(input.note, 500) } : {}),
      startedAt: ongoing ? prev.startedAt : now(),
      updatedAt: now(),
    }
    if (taskEnded(card)) card.endedAt = now()
    // 停止请求要一直留到任务真的停下：Bridge 可能正好在重启，还没看到
    else if (prev?.stopRequested && !taskEnded(prev)) card.stopRequested = true

    // 第一次显示卡片不算重来：可能刚问完主人，卡片才出现
    if (taskEnded(card) || (prev && !ongoing)) await cancelDecisions(app, tx, agent.id, conversationId)
    if (row) await updateCard(app, tx, conversationId, row.seq, card)
    const seq = row?.seq ?? (await append(app, tx, { id, conversationId, senderId: agent.id, senderKind: 'agent', card })).seq
    return { message_id: id, seq, stop_requested: !!card.stopRequested }
  })
}

/** 主人点停止。Agent 下次收消息时会看到 */
export async function requestStop(app: App, userId: string, conversationId: string, seq: number) {
  await app.db.tx(async (tx) => {
    const row = await ownCard<TaskCard>(tx, userId, conversationId, seq, 'task')
    if (taskEnded(row.card)) throw new HttpError(409, 'task_ended', '任务已经结束了')
    await updateCard(app, tx, conversationId, seq, { ...row.card, stopRequested: true, updatedAt: now() })
    tx.after(() => app.live.fire(inboxKey(row.sender_id)))
  })
}

/** 主人要求停止、但还没停下的任务 */
export async function stopRequests(sql: Sql, agentId: string): Promise<{ conversation_id: string; message_id: string }[]> {
  return sql.query(
    `SELECT conversation_id, id AS message_id FROM messages
      WHERE sender_id = $1 AND card IS NOT NULL AND card->>'status' IN ('pending', 'running', 'waiting') AND card->>'stopRequested' = 'true'`,
    [agentId],
  )
}

// ---------------- 决策 ----------------

export interface DecisionInput {
  title: string
  detail?: string
  options: DecisionOption[]
}

export async function askDecision(app: App, agent: AgentRow, conversationId: string, key: string, input: DecisionInput): Promise<{ id: string; card: DecisionCard }> {
  const id = cardId(agent.id, conversationId, key)
  return app.db.tx(async (tx) => {
    const existing = await lockCard<DecisionCard>(tx, id)
    if (existing) return { id, card: existing.card }
    const options = input.options.slice(0, 6).map((o) => ({ id: clip(o.id, 40), label: clip(o.label, 60), ...(o.tone ? { tone: o.tone } : {}) }))
    if (options.length < 2 || new Set(options.map((o) => o.id)).size !== options.length || options.some((o) => !o.id || !o.label)) {
      throw new HttpError(400, 'invalid_options', 'options 至少要有两个，每个都要有不重复的 id 和 label')
    }
    if (!(await getMembers(tx, conversationId)).some((m) => m.id === agent.owner_id)) {
      throw new HttpError(400, 'owner_absent', '你的主人不在这个会话里，没法在这里请他做决定')
    }
    const card: DecisionCard = {
      type: 'decision',
      title: clip(input.title, 200) || '需要你决定',
      ...(input.detail ? { detail: clip(input.detail, 4000) } : {}),
      options,
      status: 'pending',
      ownerId: agent.owner_id,
      updatedAt: now(),
    }
    await append(app, tx, { id, conversationId, senderId: agent.id, senderKind: 'agent', card })
    return { id, card }
  })
}

/** 等主人选。到时间还没选就返回当前状态，Agent 用同一个 key 再来等 */
export async function waitDecision(app: App, messageId: string, timeoutMs: number, signal?: AbortSignal): Promise<DecisionCard> {
  const listener = app.live.listen(decisionKey(messageId))
  try {
    const deadline = now() + timeoutMs
    for (;;) {
      const row = await app.db.one<{ card: DecisionCard }>('SELECT card FROM messages WHERE id = $1', [messageId])
      if (!row) throw new HttpError(404, 'not_found', '这个决定所在的会话已删除')
      if (row.card.status !== 'pending' || now() >= deadline || signal?.aborted || app.live.stopped) return row.card
      await listener.wait(deadline - now(), signal)
    }
  } finally {
    listener.close()
  }
}

export async function decide(app: App, userId: string, conversationId: string, seq: number, choice: string) {
  await app.db.tx(async (tx) => {
    const row = await ownCard<DecisionCard>(tx, userId, conversationId, seq, 'decision')
    if (row.card.status !== 'pending') throw new HttpError(409, 'already_decided', row.card.status === 'cancelled' ? '这个请求已经取消了' : '已经选过了')
    if (!row.card.options.some((o) => o.id === choice)) throw new HttpError(400, 'invalid_choice', '没有这个选项')
    await settle(app, tx, row, { status: 'decided', choice, decidedAt: now() })
    if (row.card.guest) return answerGuest(app, tx, row, choice)
    // 正等着的 Agent 会立即拿到结果。没在等的，像新消息一样放进收件箱；Bridge 自己会一直等，不需要
    const agent = await tx.one('SELECT vendor FROM agents WHERE id = $1', [row.sender_id])
    if (VENDORS[agent!.vendor as Vendor].link === 'mcp' && !app.live.waiting(decisionKey(row.id))) {
      await notifyAgent(app, tx, conversationId, seq, row.sender_id)
    }
  })
}

/** Agent 自己撤回，比如等太久放弃了 */
export async function cancelDecision(app: App, agent: AgentRow, conversationId: string, key: string) {
  await app.db.tx(async (tx) => {
    const row = await lockCard<DecisionCard>(tx, cardId(agent.id, conversationId, key))
    if (row?.card.status === 'pending') await settle(app, tx, row, { status: 'cancelled' })
  })
}

export async function settle(app: App, tx: Tx, row: CardRow<DecisionCard>, change: Partial<DecisionCard>) {
  await updateCard(app, tx, row.conversation_id, row.seq, { ...row.card, ...change, updatedAt: now() })
  tx.after(() => app.live.fire(decisionKey(row.id)))
}

// ---------------- 共用 ----------------

/** 找到卡片并确认操作的人就是发卡片的 Agent 的主人 */
async function ownCard<C extends Card>(tx: Tx, userId: string, conversationId: string, seq: number, type: C['type']): Promise<CardRow<C>> {
  const row = await lockCardAt<C>(tx, conversationId, seq)
  if (row?.card?.type !== type) throw new HttpError(404, 'not_found', '找不到这张卡片')
  const agent = await tx.one('SELECT owner_id FROM agents WHERE id = $1 AND revoked_at IS NULL', [row.sender_id])
  if (agent?.owner_id !== userId) throw new HttpError(403, 'not_owner', '只有它的主人可以操作')
  return row
}

/** 任务结束或重来：还没答复的请求都作废，免得主人批准了一件已经不做的事。别人想找它的请求和任务无关，留着 */
async function cancelDecisions(app: App, tx: Tx, agentId: string, conversationId: string) {
  for (const row of await openCards(tx, agentId, conversationId)) {
    if (row.card.type === 'decision' && !row.card.guest) await settle(app, tx, row as CardRow<DecisionCard>, { status: 'cancelled' })
  }
}

/** Agent 离开会话或被移除：它没做完的任务、没得到答复的请求都不会再更新了 */
export async function closeCards(app: App, tx: Tx, agentId: string, conversationId?: string) {
  for (const row of await openCards(tx, agentId, conversationId)) {
    if (row.card.type === 'decision') await settle(app, tx, row as CardRow<DecisionCard>, { status: 'cancelled' })
    else {
      const { stopRequested: _s, ...card } = row.card
      await updateCard(app, tx, row.conversation_id, row.seq, { ...card, status: 'stopped', note: '它已离开这个会话', endedAt: now(), updatedAt: now() })
    }
  }
}

export const openCards = (tx: Tx, agentId: string, conversationId?: string) =>
  tx.query<CardRow<Card>>(
    `SELECT id, conversation_id, seq, sender_id, card FROM messages
      WHERE sender_id = $1 AND card IS NOT NULL AND card->>'status' IN ('pending', 'running', 'waiting') AND ($2::text IS NULL OR conversation_id = $2)
      ORDER BY id FOR UPDATE`,
    [agentId, conversationId ?? null],
  )
