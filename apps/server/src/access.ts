import { ACCESS, defaultAccess, isBridge, isFromOutsider, type Access, type DecisionCard, type StoredMessage } from '@agent-im/protocol'
import { HttpError, now, type App } from './app.ts'
import { ownAgent } from './agents.ts'
import { cardId, clip, openCards, settle, type CardRow } from './cards.ts'
import { broadcastMember, memberConversation } from './conversations.ts'
import { getMembers, type AgentRow, type MemberRow, type Tx } from './db.ts'
import { append, getMany, notifyAgent } from './messages.ts'

/**
 * 主人之外的人能不能找它。由服务端拦：没点头的消息根本不会送到它那里，
 * 不靠 Agent 自觉，它的电脑关着也能先问主人。
 */

const EXCERPT = 40

export function checkAccess(access: unknown): Access {
  const found = ACCESS.find((a) => a === access)
  if (!found) throw new HttpError(400, 'invalid_access', '没有这种设置')
  return found
}

/** 以它的名义请主人点头。同一个人又说了一句，就只留最新的：之前说的它也看得到 */
export async function askGuest(app: App, tx: Tx, members: MemberRow[], agent: MemberRow, message: StoredMessage, reason?: string) {
  await cancelGuests(app, tx, agent.id, message.conversationId, message.senderId)
  const sender = members.find((m) => m.id === message.senderId)
  // 名字是别人自己起的，「你的 Claude」也可能是别人的，所以总是标明主人
  const owner = !sender?.ownerId ? '' : sender.ownerId === agent.ownerId ? '（在替别人问）' : `（${sender.ownerName} 的）`
  const text = (message.body?.text ?? '').replaceAll(`@${agent.name}`, '').trim()
  const line = clip(text.replace(/\s+/g, ' '), EXCERPT)
  const name = `${sender?.name ?? '有人'}${owner}`
  // 本机的点了头就能用工具，云端的只是说句话
  const title = reason
    ? `要回答 ${name}，我得先：${clip(reason.replace(/\s+/g, ' '), 80)}。可以吗？`
    : `${name} 找我${line ? `：「${line}」` : ''}，可以${isBridge(agent.vendor) ? '照做' : '回应'}吗？`
  // 主人点头的依据就是这里写的，它收到的不能比这里多：不截断，附件也列出来
  const files = message.body?.attachments?.map((a) => `「${a.name}」`).join('、')
  const detail = [text && (reason || files || text.length > EXCERPT || text.includes('\n')) ? text : '', files ? `附件：${files}` : ''].filter(Boolean).join('\n\n')
  const card: DecisionCard = {
    type: 'decision',
    title,
    ...(detail ? { detail } : {}),
    options: [
      { id: 'once', label: '同意', tone: 'primary' },
      ...(!reason ? [{ id: 'always', label: isBridge(agent.vendor) ? '以后谁来陪聊都不用问' : '以后谁找都可以' }] : []),
      { id: 'deny', label: '不行', tone: 'danger' },
    ],
    status: 'pending',
    ownerId: agent.ownerId!,
    guest: { senderId: message.senderId, seq: message.seq },
    updatedAt: now(),
  }
  await append(app, tx, { id: cardId(agent.id, message.conversationId, `guest:${message.seq}:${now()}`), conversationId: message.conversationId, senderId: agent.id, senderKind: 'agent', card })
}

/** 本机的 Agent 陪外人聊着，发现要动主人的东西才能回答 */
export async function askNeeded(app: App, agent: AgentRow, conversationId: string, seq: number, reason: string) {
  if (!reason.trim()) throw new HttpError(400, 'invalid_arguments', '请说明要做什么')
  await app.db.tx(async (tx) => {
    await tx.one('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [conversationId])
    const members = await getMembers(tx, conversationId)
    const me = members.find((m) => m.id === agent.id)
    const [message] = await getMany(tx, [{ conversationId, seq }])
    const theirs = me && message?.body && message.deliveries?.some((d) => d.agentId === agent.id) && isFromOutsider(message, members.find((m) => m.id === message.senderId), me)
    if (!theirs) throw new HttpError(404, 'not_found', '找不到这条消息')
    // 它陪聊的时候，主人改成只听自己的了
    if (me.access === 'owner') return
    if (!members.some((m) => m.id === agent.owner_id)) throw new HttpError(400, 'owner_absent', '你的主人不在这个会话里，没法请他点头')
    await askGuest(app, tx, members, me, message, reason)
  })
}

/** 主人选好了：同意就把那条消息送过去。「以后谁来陪聊都不用问」只是陪聊，不算同意它动手 */
export async function answerGuest(app: App, tx: Tx, row: CardRow<DecisionCard>, choice: string) {
  if (choice === 'deny') return
  if (choice === 'always') await storeAccess(app, tx, row.card.ownerId, row.sender_id, 'all')
  await notifyAgent(app, tx, row.conversation_id, row.card.guest!.seq, row.sender_id, choice === 'once')
}

/** 主人改设置。带上刚才被挡住的那条消息时，按新设置马上处理它 */
export async function setAccess(app: App, ownerId: string, agentId: string, input: unknown, blocked?: { conversationId: string; seq: number }) {
  const agent = await ownAgent(app, ownerId, agentId)
  const access = checkAccess(input)
  await app.db.tx(async (tx) => {
    if (blocked) await tx.one('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [blocked.conversationId])
    await storeAccess(app, tx, ownerId, agentId, access)
    if (access === 'owner') {
      await cancelGuests(app, tx, agentId)
      await dropGuests(tx, agentId)
    }
    if (!blocked || access === 'owner') return
    await memberConversation(tx, blocked.conversationId, ownerId)
    const members = await getMembers(tx, blocked.conversationId)
    const me = members.find((m) => m.id === agentId)
    const [message] = await getMany(tx, [blocked])
    const waiting = message?.body && me && message.mentions.includes(agentId) && isFromOutsider(message, members.find((m) => m.id === message.senderId), me)
    if (!waiting || message.deliveries?.some((d) => d.agentId === agentId)) return
    if (access === 'all') await notifyAgent(app, tx, blocked.conversationId, blocked.seq, agentId)
    else await askGuest(app, tx, members, me, message)
  })
}

/** 主人决定别人能不能和它单聊。已有的单聊留着，关掉后说的话不再送给它 */
export async function setAllowDirect(app: App, ownerId: string, agentId: string, allow: boolean) {
  const agent = await ownAgent(app, ownerId, agentId)
  if (allow && (agent.access ?? defaultAccess(agent.vendor)) !== 'all') throw new HttpError(400, 'invalid_access', '先把「谁可以找它」改成「群里的人都可以」')
  await app.db.tx(async (tx) => {
    if (await tx.run('UPDATE agents SET allow_direct = $2 WHERE id = $1 AND allow_direct <> $2 AND revoked_at IS NULL', [agentId, allow])) await announce(app, tx, ownerId, agentId)
  })
}

/** 外人的话还在排队、没交给它的，收回来。主人点过头的、已经在处理的不动 */
async function dropGuests(tx: Tx, agentId: string) {
  const queued = await tx.query(
    `SELECT d.id, d.conversation_id, m.sender_id, m.for_guest FROM deliveries d JOIN messages m ON m.conversation_id = d.conversation_id AND m.seq = d.seq
      WHERE d.agent_id = $1 AND d.delivered_at IS NULL AND d.acked_at IS NULL AND m.sender_kind <> 'system' AND NOT d.steps @> '[{"approved":true}]'
      ORDER BY d.id FOR UPDATE OF d`,
    [agentId],
  )
  const rooms = new Map<string, MemberRow[]>()
  const drop: number[] = []
  for (const q of queued) {
    const members = rooms.get(q.conversation_id) ?? (await getMembers(tx, q.conversation_id))
    rooms.set(q.conversation_id, members)
    const me = members.find((m) => m.id === agentId)
    if (me && isFromOutsider({ forGuest: q.for_guest }, members.find((m) => m.id === q.sender_id) ?? { id: q.sender_id }, me)) drop.push(q.id)
  }
  if (drop.length) await tx.run('DELETE FROM deliveries WHERE id = ANY($1)', [drop])
}

async function storeAccess(app: App, tx: Tx, ownerId: string, agentId: string, access: Access) {
  // 单聊里没有主人，没法先问他，所以不再是谁都能找时，单聊也一起关掉
  if (!(await tx.run("UPDATE agents SET access = $2, allow_direct = allow_direct AND $2 = 'all' WHERE id = $1 AND access IS DISTINCT FROM $2 AND revoked_at IS NULL", [agentId, access]))) return
  await announce(app, tx, ownerId, agentId)
}

/** 设置变了，告诉主人和跟它在同一个会话里的人 */
async function announce(app: App, tx: Tx, ownerId: string, agentId: string) {
  const joined = await tx.query('SELECT conversation_id AS id FROM members WHERE member_id = $1 ORDER BY conversation_id', [agentId])
  for (const c of joined) await broadcastMember(app, tx, c.id, agentId)
  tx.after(() => app.live.push([ownerId], { type: 'agents_changed' }))
}

async function cancelGuests(app: App, tx: Tx, agentId: string, conversationId?: string, senderId?: string) {
  for (const row of await openCards(tx, agentId, conversationId)) {
    if (row.card.type !== 'decision' || !row.card.guest || (senderId && row.card.guest.senderId !== senderId)) continue
    await settle(app, tx, row as CardRow<DecisionCard>, { status: 'cancelled' })
  }
}
