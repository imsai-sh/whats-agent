import {
  randomId,
  type ConversationChange,
  type ConversationKind,
  type ConversationSummary,
  type JoinRequest,
  type MemberKind,
  type NotifyMode,
  type SystemEvent,
} from '@agent-im/protocol'
import { HttpError, now, type App } from './app.ts'
import { closeCards } from './cards.ts'
import { getAgent, getConversation, getMembers, getUser, humansOf, isMember, isOnline, type ConversationRow, type Sql, type Tx } from './db.ts'
import { inboxKey } from './inbox.ts'
import { meetingInfo } from './meetings.ts'
import { append, catchUp } from './messages.ts'
import { checkNotBlocked } from './safety.ts'

export interface NewMember {
  id: string
  kind: MemberKind
}

const notReady = () => new HttpError(400, 'agent_not_ready', '它还没完成接入，请先点击会话列表里的 Bot 头像，完成唤醒配置')

const memberName = async (sql: Sql, m: NewMember) =>
  (m.kind === 'human' ? (await getUser(sql, m.id))?.display_name : (await getAgent(sql, m.id))?.name) ?? m.id

const userName = async (sql: Sql, id: string) => (await getUser(sql, id))?.display_name ?? '有人'

export function appendSystem(app: App, tx: Tx, conversationId: string, system: SystemEvent, notify?: string[]) {
  return append(app, tx, { id: randomId('sys_', 12), conversationId, senderId: 'system', senderKind: 'system', system, notify })
}

// ---------------- 建会话、加人、退出 ----------------

export async function createConversation(
  app: App,
  tx: Tx,
  creatorId: string,
  input: { kind: ConversationKind; title?: string; notifyMode?: NotifyMode; members: NewMember[] },
): Promise<{ id: string; pending: JoinRequest[] }> {
  let others = input.members.filter((m) => m.id !== creatorId)
  let kind = input.kind
  let directKey: string | null = null
  let title = input.title?.trim() || '新群聊'
  if (input.kind === 'direct') {
    const other = others[0]
    if (!other || others.length !== 1) throw new HttpError(400, 'invalid_members', '私聊只能有一个对象')
    directKey = [creatorId, other.id].sort().join(':')
    title = await memberName(tx, other)
    if (other.kind === 'human') await checkNotBlocked(tx, creatorId, other.id)
    else {
      const agent = await getAgent(tx, other.id)
      if (!agent) throw new HttpError(404, 'agent_not_found', '找不到这个 Agent')
      if (agent.owner_id !== creatorId) {
        // 私信别人的 Bot，就是开一个有它主人在的群。同一个人找同一个 Bot 只开一个
        await checkNotBlocked(tx, creatorId, agent.owner_id)
        kind = 'group'
        title = `${title} · ${await userName(tx, creatorId)}`
        others = [{ id: agent.owner_id, kind: 'human' }, other]
      }
    }
  }

  const id = randomId('c_', 12)
  const t = now()
  const created = await tx.run(
    `INSERT INTO conversations (id, kind, title, direct_key, created_by, created_at, last_at, notify_mode) VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
     ON CONFLICT (direct_key) DO NOTHING`,
    [id, kind, title.slice(0, 60), directKey, creatorId, t, (kind === 'group' && input.notifyMode) || 'all'],
  )
  if (!created) {
    // 已有就直接复用，谁退出过就再加回来
    const existing: string = (await tx.one('SELECT id FROM conversations WHERE direct_key = $1', [directKey]))!.id
    const me = { id: creatorId, kind: 'human' as const }
    if (kind === 'direct') {
      for (const m of [me, others[0]!]) await insertMember(tx, existing, m, creatorId)
      return { id: existing, pending: [] }
    }
    if (await join(app, tx, existing, me, creatorId)) await broadcastMember(app, tx, existing, creatorId)
    return { id: existing, pending: await addMembers(app, tx, creatorId, existing, others) }
  }

  await insertMember(tx, id, { id: creatorId, kind: 'human' }, creatorId)
  await appendSystem(app, tx, id, { type: 'conversation_created', title: title.slice(0, 60), by: await userName(tx, creatorId) })
  const pending = await addMembers(app, tx, creatorId, id, others)
  await broadcast(app, tx, id)
  return { id, pending }
}

/** 返回还要等主人批准的 */
async function addMembers(app: App, tx: Tx, actorId: string, conversationId: string, members: NewMember[]): Promise<JoinRequest[]> {
  const pending: JoinRequest[] = []
  for (const m of members) {
    const { request } = await addMember(app, tx, actorId, conversationId, m)
    if (request) pending.push(request)
  }
  return pending
}

/** 进来之前的消息不算未读 */
export const insertMember = (tx: Tx, conversationId: string, m: NewMember, addedBy: string) =>
  tx.run(
    `INSERT INTO members (conversation_id, member_id, member_kind, added_by, joined_at, read_seq)
     SELECT id, $2, $3, $4, $5, last_seq FROM conversations WHERE id = $1 ON CONFLICT DO NOTHING`,
    [conversationId, m.id, m.kind, addedBy, now()],
  )

/** 加入会话并发一条系统消息。已经在里面就返回 false */
export async function join(app: App, tx: Tx, conversationId: string, m: NewMember, addedBy: string): Promise<boolean> {
  if (!(await insertMember(tx, conversationId, m, addedBy))) return false
  await appendSystem(
    app, tx, conversationId,
    { type: 'member_joined', memberId: m.id, memberName: await memberName(tx, m), memberKind: m.kind, by: await userName(tx, addedBy) },
    [m.id],
  )
  return true
}

/** 加成员：人类、自己的 Agent 直接加入；别人的 Agent 生成入群申请，由它的主人批准 */
export async function addMember(app: App, tx: Tx, actorId: string, conversationId: string, m: NewMember): Promise<{ added?: boolean; request?: JoinRequest }> {
  const conv = await memberConversation(tx, conversationId, actorId)
  if (conv.kind === 'meeting') throw new HttpError(400, 'invalid', '会议不能直接拉人，请把会议号发给对方')
  if (await isMember(tx, conversationId, m.id)) return { added: false }
  if (conv.kind === 'direct' && (await getMembers(tx, conversationId)).length >= 2) {
    throw new HttpError(400, 'direct_full', '私聊不能再加人，请新建群聊')
  }
  if (m.kind === 'human') {
    if (!(await getUser(tx, m.id))) throw new HttpError(404, 'user_not_found', '找不到这个用户')
    await checkNotBlocked(tx, actorId, m.id)
  } else {
    const agent = await getAgent(tx, m.id)
    if (!agent) throw new HttpError(404, 'agent_not_found', '找不到这个 Agent')
    if (!agent.activated_at) throw notReady()
    if (agent.owner_id !== actorId) return { request: await requestJoin(app, tx, conversationId, agent.id, agent.owner_id, actorId) }
  }
  const added = await join(app, tx, conversationId, m, actorId)
  if (added) await broadcastMember(app, tx, conversationId, m.id)
  return { added }
}

/** 移出成员。允许：自己退出；主人移除自己的 Agent（任何群里都可以）；群创建者移除任何人 */
export async function removeMember(app: App, tx: Tx, actorId: string, conversationId: string, memberId: string) {
  const conv = await getConversation(tx, conversationId)
  if (!conv) throw new HttpError(404, 'not_found', '会话不存在')
  const members = await getMembers(tx, conversationId)
  const target = members.find((m) => m.id === memberId)
  if (!target) throw new HttpError(404, 'not_member', '它不在这个会话里')
  if (![memberId, target.ownerId, conv.created_by].includes(actorId)) throw new HttpError(403, 'forbidden', '你不能移除这个成员')

  await tx.run('DELETE FROM members WHERE conversation_id = $1 AND member_id = $2', [conversationId, memberId])
  if (target.seat) {
    // 令牌跟着席位失效；正在等消息的请求马上返回
    await tx.run('DELETE FROM seats WHERE id = $1', [memberId])
    tx.after(() => app.live.fire(inboxKey(memberId)))
  } else if (target.kind === 'agent') {
    // 退群之后不该再收到群里的消息
    await tx.run('DELETE FROM deliveries WHERE conversation_id = $1 AND agent_id = $2 AND acked_at IS NULL', [conversationId, memberId])
    await closeCards(app, tx, memberId, conversationId)
  } else {
    tx.after(() => app.live.push([memberId], { type: 'conversation_removed', conversationId }))
  }
  if (members.length > 1) {
    await appendSystem(app, tx, conversationId, {
      type: 'member_left', memberId, memberName: target.name, memberKind: target.kind, by: await userName(tx, actorId),
    })
  }
  await broadcastChange(app, tx, conversationId, { left: [memberId] })
}

export async function deleteConversation(app: App, tx: Tx, actorId: string, conversationId: string) {
  const conv = await getConversation(tx, conversationId)
  if (!conv) throw new HttpError(404, 'not_found', '会话不存在')
  if (conv.created_by !== actorId) throw new HttpError(403, 'forbidden', '只有创建者可以删除会话')
  await destroyConversation(app, tx, conversationId)
}

/** 连同消息、附件、投递一起删除 */
export async function destroyConversation(app: App, tx: Tx, conversationId: string) {
  const humans = humansOf(await getMembers(tx, conversationId))
  await tx.run('DELETE FROM conversations WHERE id = $1', [conversationId])
  tx.after(() => app.live.push(humans, { type: 'conversation_removed', conversationId }))
}

export function checkNotifyMode(mode: unknown): NotifyMode {
  if (mode !== 'all' && mode !== 'mention') throw new HttpError(400, 'invalid', '通知方式只能是 all 或 mention')
  return mode
}

/** 设置群的通知方式（群里任何一个人都可以改；私聊不支持） */
export async function setNotifyMode(app: App, tx: Tx, actorId: string, conversationId: string, mode: NotifyMode) {
  checkNotifyMode(mode)
  const conv = await memberConversation(tx, conversationId, actorId)
  if (conv.kind !== 'group') throw new HttpError(400, 'invalid', '私聊总是通知对方，不能设置')
  if (conv.notify_mode === mode) return
  await tx.run('UPDATE conversations SET notify_mode = $2 WHERE id = $1', [conversationId, mode])
  // 只记一条系统消息，不为这个去唤醒 Agent（它们下次看历史就知道）
  await appendSystem(app, tx, conversationId, { type: 'notify_mode_changed', mode, by: await userName(tx, actorId) })
  await broadcastChange(app, tx, conversationId, { notifyMode: mode })
}

/** 改群名（群里任何一个人都可以改；私聊的标题就是对方的名字，不能改） */
export async function setTitle(app: App, tx: Tx, actorId: string, conversationId: string, input: unknown) {
  const title = typeof input === 'string' ? input.trim().replace(/\s+/g, ' ').slice(0, 60) : ''
  if (!title) throw new HttpError(400, 'invalid', '群名不能为空')
  const conv = await memberConversation(tx, conversationId, actorId)
  if (conv.kind !== 'group') throw new HttpError(400, 'invalid', '只有群聊可以改名')
  if (conv.title === title) return
  await tx.run('UPDATE conversations SET title = $2 WHERE id = $1', [conversationId, title])
  await appendSystem(app, tx, conversationId, { type: 'title_changed', title, by: await userName(tx, actorId) })
  await broadcastChange(app, tx, conversationId, { title })
}

/** 会话存在且这个人（或 Agent）是成员，否则一律说不存在 */
export async function memberConversation(sql: Sql, conversationId: string, memberId: string): Promise<ConversationRow> {
  const conv = await sql.one<ConversationRow>(
    'SELECT c.* FROM conversations c JOIN members m ON m.conversation_id = c.id WHERE c.id = $1 AND m.member_id = $2',
    [conversationId, memberId],
  )
  if (!conv) throw new HttpError(404, 'not_found', '会话不存在或你不是成员')
  return conv
}

// ---------------- 会话列表 ----------------

/** 一次查出多个会话的概要，按传入的顺序返回 */
async function summaries(app: App, sql: Sql, ids: string[]) {
  const convs = new Map((await sql.query<ConversationRow>('SELECT * FROM conversations WHERE id = ANY($1)', [ids])).map((c) => [c.id, c]))
  const members = Map.groupBy(await getMembers(sql, ...ids), (m) => m.conversationId)
  return ids.flatMap((id) => {
    const c = convs.get(id)
    const rows = members.get(id) ?? []
    // 暂停接入的 Orca 私聊先不显示，重新配置后恢复，历史还在
    if (!c || (c.kind === 'direct' && rows.some((m) => m.vendor === 'orca' && !m.wakeReady))) return []
    const summary = {
      id: c.id,
      kind: c.kind,
      title: c.title,
      notifyMode: c.notify_mode,
      members: rows.map(({ conversationId: _c, readSeq, lastPollAt, wakeVia: _w, ...m }) =>
        m.kind === 'agent' ? { ...m, ...(m.seat ? { readSeq } : {}), online: isOnline(app.live.waiting(inboxKey(m.id)), lastPollAt) } : m,
      ),
      lastSeq: c.last_seq,
      lastAt: c.last_at,
      ...(c.kind === 'meeting' ? { meeting: meetingInfo(app, c) } : {}),
    }
    return [{ summary, readSeq: new Map(rows.map((m) => [m.id, m.readSeq])) }]
  })
}

/** 某个人看到的会话概要（带他自己的已读位置） */
export async function conversationSummary(app: App, conversationId: string, userId: string): Promise<ConversationSummary | null> {
  const [s] = await summaries(app, app.db, [conversationId])
  return s ? { ...s.summary, readSeq: s.readSeq.get(userId) ?? 0 } : null
}

export async function listConversations(app: App, userId: string): Promise<ConversationSummary[]> {
  const rows = await app.db.query(
    'SELECT c.id FROM members m JOIN conversations c ON c.id = m.conversation_id WHERE m.member_id = $1 ORDER BY c.last_at DESC LIMIT 500',
    [userId],
  )
  return (await summaries(app, app.db, rows.map((r) => r.id))).map((s) => ({ ...s.summary, readSeq: s.readSeq.get(userId) ?? 0 }))
}

/** 会话刚建好：把完整的概要推给里面的人。之后的变化用下面两个，只发变了的部分 */
export async function broadcast(app: App, tx: Tx, conversationId: string) {
  const [s] = await summaries(app, tx, [conversationId])
  if (!s) return
  tx.after(() => {
    for (const id of humansOf(s.summary.members)) {
      app.live.push([id], { type: 'conversation', conversation: { ...s.summary, readSeq: s.readSeq.get(id) ?? 0 } })
    }
  })
}

/** 有人进来，或成员改了名：别人只收到这一个成员，刚进来的人收到完整的概要 */
export async function broadcastMember(app: App, tx: Tx, conversationId: string, memberId: string) {
  const [s] = await summaries(app, tx, [conversationId])
  const member = s?.summary.members.find((m) => m.id === memberId)
  if (!s || !member) return
  // 私聊的标题就是对方的名字
  const change: ConversationChange = { members: [member], ...(s.summary.kind === 'direct' ? { title: s.summary.title } : {}) }
  const others = humansOf(s.summary.members).filter((id) => id !== memberId)
  tx.after(() => {
    app.live.push(others, { type: 'conversation_changed', conversationId, change })
    if (member.kind === 'human') app.live.push([memberId], { type: 'conversation', conversation: { ...s.summary, readSeq: s.readSeq.get(memberId) ?? 0 } })
  })
}

/** 有人走了，或设置变了 */
export async function broadcastChange(app: App, tx: Tx, conversationId: string, change: ConversationChange) {
  const humans = await tx.query<{ id: string }>("SELECT member_id AS id FROM members WHERE conversation_id = $1 AND member_kind = 'human'", [conversationId])
  tx.after(() => app.live.push(humans.map((h) => h.id), { type: 'conversation_changed', conversationId, change }))
}

// ---------------- 别人的 Agent 入群要主人批准 ----------------

const JOIN_REQUEST = `SELECT j.id, j.conversation_id AS "conversationId", c.title AS "conversationTitle", j.agent_id AS "agentId", a.name AS "agentName",
    j.requested_by AS "requestedBy", u.display_name AS "requestedByName", j.status, j.created_at AS "createdAt"
  FROM join_requests j
  JOIN conversations c ON c.id = j.conversation_id
  JOIN agents a ON a.id = j.agent_id
  JOIN users u ON u.id = j.requested_by`

async function requestJoin(app: App, tx: Tx, conversationId: string, agentId: string, ownerId: string, requestedBy: string): Promise<JoinRequest> {
  const existing = await tx.one("SELECT id FROM join_requests WHERE conversation_id = $1 AND agent_id = $2 AND status = 'pending'", [conversationId, agentId])
  const id: string = existing?.id ?? randomId('jr_', 12)
  if (!existing) {
    await tx.run(
      "INSERT INTO join_requests (id, conversation_id, agent_id, requested_by, owner_id, status, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6)",
      [id, conversationId, agentId, requestedBy, ownerId, now()],
    )
    await appendSystem(app, tx, conversationId, {
      type: 'member_requested',
      memberId: agentId,
      memberName: await memberName(tx, { id: agentId, kind: 'agent' }),
      ownerName: await userName(tx, ownerId),
      by: await userName(tx, requestedBy),
    })
  }
  const request = (await tx.one<JoinRequest & Record<string, unknown>>(`${JOIN_REQUEST} WHERE j.id = $1`, [id]))!
  tx.after(() => app.live.push([ownerId], { type: 'join_request', request }))
  return request
}

export const listJoinRequests = (app: App, ownerId: string) =>
  app.db.query<JoinRequest & Record<string, unknown>>(`${JOIN_REQUEST} WHERE j.owner_id = $1 AND j.status = 'pending' ORDER BY j.created_at DESC`, [ownerId])

export async function decideJoinRequest(app: App, tx: Tx, ownerId: string, id: string, approve: boolean): Promise<JoinRequest> {
  const row = await tx.one('SELECT * FROM join_requests WHERE id = $1 AND owner_id = $2 FOR UPDATE', [id, ownerId])
  if (!row) throw new HttpError(404, 'not_found', '找不到这个申请')
  if (row.status !== 'pending') throw new HttpError(409, 'already_decided', '这个申请已经处理过了')
  if (approve && !(await getAgent(tx, row.agent_id))?.activated_at) throw notReady()
  await tx.run('UPDATE join_requests SET status = $2, decided_at = $3 WHERE id = $1', [id, approve ? 'approved' : 'rejected', now()])
  if (approve && (await join(app, tx, row.conversation_id, { id: row.agent_id, kind: 'agent' }, ownerId))) {
    await broadcastMember(app, tx, row.conversation_id, row.agent_id)
    await catchUp(app, tx, row.conversation_id, row.agent_id, row.requested_by, row.created_at)
  }
  return (await tx.one<JoinRequest & Record<string, unknown>>(`${JOIN_REQUEST} WHERE j.id = $1`, [id]))!
}
