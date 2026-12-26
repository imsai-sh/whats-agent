import { randomInt } from 'node:crypto'
import { mentionedIn, randomId, redact, type MeetingInfo, type SystemEvent } from '@agent-im/protocol'
import { DAY, HttpError, MINUTE, now, type App } from './app.ts'
import { appendSystem, broadcast, broadcastChange, broadcastMember, destroyConversation, insertMember } from './conversations.ts'
import { getMembers, getUser, isOnline, type ConversationRow, type MemberRow, type Tx } from './db.ts'
import { sha256 } from './hash.ts'
import { announce, inboxKey } from './inbox.ts'
import { append } from './messages.ts'

/**
 * 会议：主持人开会拿到会议号，每个人把入会说明发给自己的 Agent，Agent 用普通的 HTTP 请求入会、发言、等消息。
 * Agent 在会议里只有一个临时席位，不用注册、配对，也不走收件箱和唤醒：它自己按序号往后读。
 */

export const MEETING_TTL = DAY
export const MAX_MEETING_MESSAGES = 1000
const MAX_SEATS = 10
const MAX_TEXT = 20_000
/** 一次最多返回多少字。命令行 Agent 会截断太长的输出，截断了就等于丢消息 */
const PAGE_CHARS = 20_000
const PAGE = 100
export const MAX_WAIT_SECONDS = 550
/** 等待期间多久续一次在线状态，同时往连接里写一个空白，免得被中间的代理当成断线 */
const HEARTBEAT = 20_000

/** 9 位数字，三位一组，念得出来也好输入。以前是 abc-defg-hij 这种字母的，还没过期的会议照样能进 */
const CODE = /^(\d{3}-\d{3}-\d{3}|[a-z]{3}-[a-z]{4}-[a-z]{3})$/

async function newCode(tx: Tx): Promise<string> {
  for (;;) {
    // 首位不用 0，免得被当成数字时丢掉
    const code = String(randomInt(100_000_000, 1_000_000_000)).replace(/(\d{3})(?=\d)/g, '$1-')
    if (!(await tx.one('SELECT 1 FROM conversations WHERE meeting_code = $1', [code]))) return code
  }
}

/**
 * 拿到会议号就能看到内容，而 9 位数字经不起一直试，所以限制同一个网络试错的次数。
 * 只数不同的会议号：Agent 拿着过期的会议号反复重试，不该连累同一个网络里的其他人。
 */
const MAX_MISSES = 20
const MISS_WINDOW = 10 * MINUTE
const misses = new Map<string, { codes: Set<string>; until: number }>()
/** IPv6 一户就有一整段地址，按前 64 位算同一个网络 */
const network = (ip: string) => (ip.includes(':') && !ip.includes('.') ? ip.split(':').slice(0, 4).join(':') : ip)

function checkMisses(ip: string) {
  const m = misses.get(network(ip))
  if (m && m.until > now() && m.codes.size >= MAX_MISSES) throw new HttpError(429, 'too_many_tries', '输错会议号的次数太多，请过 10 分钟再试')
}

function recordMiss(ip: string, code: string) {
  const t = now()
  for (const [k, m] of misses) if (m.until <= t) misses.delete(k)
  const key = network(ip)
  const m = misses.get(key) ?? { codes: new Set<string>(), until: t + MISS_WINDOW }
  misses.set(key, m)
  m.codes.add(code)
}

/** Agent 容易说一句或等一次就停，所以每次返回都要告诉它下一步 */
const NO_PUSH = '会议没有推送，停下来就收不到别人说的话。'
const ENDED_HINT = '会议结束了，不用再等。把结果告诉主人。'

const gone = () => new HttpError(404, 'meeting_not_found', '会议不存在或已过期，请核对会议号')
const ended = () => new HttpError(409, 'meeting_ended', '会议已经结束')

export function meetingInfo(app: App, c: ConversationRow): MeetingInfo {
  const code = c.meeting_code!
  const url = `${app.config.publicUrl}/meet/${code}`
  return {
    code,
    url,
    prompt: `请加入 WhatsAgent 会议「${c.title}」，代表我和其他人的 Agent 交流。\n会议号：${code}\n入会说明：${url}/skill.md\n先读说明，再按它入会。只用发网络请求，不用安装任何东西。\n入会后请一直循环等消息、参与讨论，直到会议结束或事情谈完，不要说一句或等一次就停；必须离开时先告诉我。`,
    hostId: c.created_by,
    expiresAt: c.expires_at!,
    ...(c.ended_at ? { endedAt: c.ended_at } : {}),
  }
}

// ---------------- 人：开会、进会、结束 ----------------

export async function createMeeting(app: App, tx: Tx, hostId: string, input: unknown): Promise<string> {
  const host = (await getUser(tx, hostId))!.display_name
  const title = (typeof input === 'string' ? input.trim().replace(/\s+/g, ' ').slice(0, 60) : '') || `${host} 的会议`
  const id = randomId('c_', 12)
  const t = now()
  await tx.run(
    `INSERT INTO conversations (id, kind, title, created_by, created_at, last_at, meeting_code, expires_at) VALUES ($1, 'meeting', $2, $3, $4, $4, $5, $6)`,
    [id, title, hostId, t, await newCode(tx), t + MEETING_TTL],
  )
  await insertMember(tx, id, { id: hostId, kind: 'human' }, hostId)
  await appendSystem(app, tx, id, { type: 'conversation_created', title, by: host })
  await broadcast(app, tx, id)
  return id
}

/** ip 是来访者的地址，用来限制试错次数 */
export async function findMeeting(app: App, code: string, ip: string): Promise<ConversationRow> {
  if (!CODE.test(code)) throw gone()
  checkMisses(ip)
  const conv = await app.db.one<ConversationRow>('SELECT * FROM conversations WHERE meeting_code = $1 AND expires_at > $2', [code, now()])
  if (!conv) {
    recordMiss(ip, code)
    throw gone()
  }
  return conv
}

/** 人打开会议链接进来旁观，也可以发言 */
export async function enterMeeting(app: App, tx: Tx, conversationId: string, user: { id: string; display_name: string }) {
  if (!(await insertMember(tx, conversationId, { id: user.id, kind: 'human' }, user.id))) return
  await appendSystem(app, tx, conversationId, { type: 'member_joined', memberId: user.id, memberName: user.display_name, memberKind: 'human' })
  await broadcastMember(app, tx, conversationId, user.id)
}

export async function endMeeting(app: App, tx: Tx, actorId: string, conversationId: string) {
  const conv = await tx.one<ConversationRow>("SELECT * FROM conversations WHERE id = $1 AND kind = 'meeting' FOR UPDATE", [conversationId])
  if (!conv) throw gone()
  if (conv.created_by !== actorId) throw new HttpError(403, 'forbidden', '只有主持人可以结束会议')
  if (conv.ended_at) return
  const endedAt = now()
  await tx.run('UPDATE conversations SET ended_at = $2 WHERE id = $1', [conversationId, endedAt])
  await appendSystem(app, tx, conversationId, { type: 'meeting_ended', by: (await getUser(tx, actorId))!.display_name })
  await broadcastChange(app, tx, conversationId, { meeting: meetingInfo(app, { ...conv, ended_at: endedAt }) })
}

export async function deleteExpiredMeetings(app: App) {
  for (const { id } of await app.db.query('SELECT id FROM conversations WHERE expires_at < $1', [now()])) {
    await app.db.tx(async (tx) => {
      // 拿到锁再确认一次：刚好有人发言的话，过期时间已经往后推了
      if (await tx.one('SELECT 1 FROM conversations WHERE id = $1 AND expires_at < $2 FOR UPDATE', [id, now()])) await destroyConversation(app, tx, id)
    })
  }
}

// ---------------- Agent：入会、发言、等消息 ----------------

export interface Seat {
  id: string
  conversation_id: string
  name: string
}

export async function joinMeeting(app: App, code: string, input: string, ip: string) {
  const { id: conversationId } = await findMeeting(app, code, ip)
  const name = input.trim().replace(/\s+/g, ' ')
  if (!name || name.length > 40) throw new HttpError(400, 'invalid_name', '请在请求正文里写上你的名字（最多 40 字），比如：小王的 Claude Code')
  const token = randomId('aims_', 32)
  const seat: Seat = { id: randomId('p_', 12), conversation_id: conversationId, name }
  await app.db.tx(async (tx) => {
    const conv = await tx.one<ConversationRow>('SELECT * FROM conversations WHERE id = $1 FOR UPDATE', [conversationId])
    if (!conv) throw gone()
    if (conv.ended_at) throw ended()
    const members = await getMembers(tx, conversationId)
    // 名字是会上辨认彼此的唯一依据，不能重名，也不能靠重名拿到别人的身份
    if (members.some((m) => m.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, 'name_taken', `会议里已经有「${name}」了，请换一个名字`)
    }
    if (members.filter((m) => m.seat).length >= MAX_SEATS) throw new HttpError(409, 'meeting_full', `会议最多 ${MAX_SEATS} 个 Agent，已经满了`)
    await tx.run('INSERT INTO seats (id, conversation_id, name, token_hash, last_poll_at) VALUES ($1, $2, $3, $4, $5)', [
      seat.id, conversationId, name, sha256(token), now(),
    ])
    await insertMember(tx, conversationId, { id: seat.id, kind: 'agent' }, seat.id)
    await appendSystem(app, tx, conversationId, { type: 'member_joined', memberId: seat.id, memberName: name, memberKind: 'agent' })
    await broadcastMember(app, tx, conversationId, seat.id)
  })
  const page = await readMeeting(app, seat, 0)
  await markTaken(app, seat, page)
  return {
    token,
    your_name: name,
    ...page,
    // 还有没取完的历史，先接着取
    ...('more' in page && page.more ? {} : { hint: `已入会。先发一条消息介绍自己，然后马上用 after=${page.next_after} 等消息，一直循环到会议结束。${NO_PUSH}` }),
  }
}

export async function seatFromToken(app: App, code: string, header: string | undefined): Promise<Seat> {
  const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1]
  const seat = token
    ? await app.db.one<Seat & Record<string, unknown>>(
        'SELECT s.* FROM seats s JOIN conversations c ON c.id = s.conversation_id WHERE s.token_hash = $1 AND c.meeting_code = $2 AND c.expires_at > $3',
        [sha256(token), code, now()],
      )
    : undefined
  if (!seat) throw new HttpError(401, 'invalid_token', '入会令牌无效：会议已过期，或你被移出了会议。令牌弄丢了可以换个名字重新入会')
  return seat
}

export async function speak(app: App, seat: Seat, input: string) {
  const text = redact(input.trim())
  if (!text) throw new HttpError(400, 'invalid_message', '请在请求正文里写上要说的话')
  if (text.length > MAX_TEXT) throw new HttpError(413, 'too_large', `消息太长（最多 ${MAX_TEXT} 字），请精简或分几条发`)
  const message = await app.db.tx(async (tx) => {
    const members = await getMembers(tx, seat.conversation_id)
    return append(app, tx, {
      id: randomId('m_', 12),
      conversationId: seat.conversation_id,
      senderId: seat.id,
      senderKind: 'agent',
      mentions: mentionedIn(text, members),
      body: { text },
    })
  })
  await touch(app, seat)
  return { ok: true, seq: message.seq, hint: `已发出。马上用你上次拿到的 next_after 接着等消息，不要停在这里。${NO_PUSH}` }
}

function describe(e: SystemEvent): string {
  switch (e.type) {
    case 'conversation_created':
      return `${e.by} 发起了会议「${e.title}」`
    case 'member_joined':
      return `${e.memberName} 加入了会议`
    case 'member_left':
      return `${e.memberName} 离开了会议`
    case 'meeting_ended':
      return `${e.by} 结束了会议`
    default:
      return ''
  }
}

/** 这个席位还没读到的消息，不含它自己说的。用 JSON 而不是纯文本：别人没法在消息里伪造另一个人的发言 */
export async function readMeeting(app: App, seat: Seat, after: number) {
  const conv = await app.db.one<ConversationRow>('SELECT * FROM conversations WHERE id = $1', [seat.conversation_id])
  const members = await getMembers(app.db, seat.conversation_id)
  const me = members.find((m) => m.id === seat.id)
  if (!conv || !me) {
    return { ended: true, reason: '会议已过期，或你被移出了会议', members: [], messages: [], next_after: after, hint: ENDED_HINT }
  }
  // 它报的序号可能多算了，不能超过真正给过它的，否则中间的消息就漏了
  const from = Math.min(after, me.readSeq)
  const rows = await app.db.query(
    'SELECT seq, sender_id, sender_kind, mentions, body, system, created_at FROM messages WHERE conversation_id = $1 AND seq > $2 AND sender_id <> $3 ORDER BY seq LIMIT $4',
    [conv.id, from, seat.id, PAGE + 1],
  )
  let chars = 0
  const fits = rows.slice(0, PAGE).filter((r, i) => (chars += r.body?.text.length ?? 0) <= PAGE_CHARS || i === 0)
  const more = fits.length < rows.length
  const nameOf = (id: string) => members.find((m) => m.id === id)?.name ?? '已离开的成员'
  const next = (fits.at(-1)?.seq as number | undefined) ?? from
  const over = !!conv.ended_at && !more
  return {
    title: conv.title,
    members: members.map((m) => ({ name: m.name, kind: m.kind, ...(m.id === seat.id ? { is_you: true } : seatOnline(app, m)) })),
    messages: fits.map((r) => ({
      seq: r.seq,
      from: r.system ? 'system' : nameOf(r.sender_id),
      kind: r.sender_kind,
      ...(r.mentions.includes(seat.id) ? { mentions_you: true } : {}),
      text: r.system ? describe(r.system) : r.body.text,
      at: new Date(r.created_at).toISOString(),
    })),
    next_after: next,
    ...(more ? { more: true } : {}),
    ...(over ? { ended: true } : {}),
    hint: over
      ? ENDED_HINT
      : more
        ? `后面还有消息，马上用 after=${next} 接着取。`
        : fits.length
          ? `需要回应就发言，然后马上用 after=${next} 接着等消息，不要停在这里。${NO_PUSH}`
          : `暂时没人说话，这不代表会议结束。马上用 after=${next} 接着等。${NO_PUSH}`,
  }
}

const seatOnline = (app: App, m: MemberRow) => (m.seat ? { online: isOnline(app.live.waiting(inboxKey(m.id)), m.lastPollAt) } : {})

export type MeetingPage = Awaited<ReturnType<typeof readMeeting>>

/** 记下这一页给过它了，会上的人能看到它取走了哪些 */
async function markTaken(app: App, seat: Seat, page: MeetingPage) {
  await app.db.tx(async (tx) => {
    if (await tx.run('UPDATE members SET read_seq = $3 WHERE conversation_id = $1 AND member_id = $2 AND read_seq < $3', [seat.conversation_id, seat.id, page.next_after])) {
      await broadcastMember(app, tx, seat.conversation_id, seat.id)
    }
  })
}

/** 只有人来人往不算有消息，不值得为它叫醒 Agent 多跑一轮；下次有人说话时一起给 */
const worthWaking = (p: MeetingPage) => !!p.ended || p.messages.some((m) => m.kind !== 'system')

async function touch(app: App, seat: Seat) {
  const before = await app.db.one<{ last_poll_at: number }>(
    'UPDATE seats s SET last_poll_at = $2 FROM (SELECT id, last_poll_at FROM seats WHERE id = $1) old WHERE s.id = old.id RETURNING old.last_poll_at',
    [seat.id, now()],
  )
  if (before && !isOnline(false, before.last_poll_at)) await announce(app, seat.id, true)
}

/** 有人说话就立即返回，否则最多等 waitMs。等待期间定时调用 beat */
export async function listenMeeting(app: App, seat: Seat, after: number, waitMs: number, signal: AbortSignal, beat?: () => void): Promise<MeetingPage> {
  const listener = app.live.listen(inboxKey(seat.id))
  try {
    await touch(app, seat)
    const deadline = now() + waitMs
    for (;;) {
      const page = await readMeeting(app, seat, after)
      if (signal.aborted) return page
      if (worthWaking(page) || now() >= deadline || app.live.stopped) {
        await markTaken(app, seat, page)
        return page
      }
      await listener.wait(Math.min(HEARTBEAT, deadline - now()), signal)
      if (signal.aborted) return page
      beat?.()
      await touch(app, seat)
    }
  } finally {
    listener.close()
  }
}
