import type { ClientEvent, ConversationChange, ConversationSummary, StoredMessage, TaskCard } from '@agent-im/protocol'
import { beforeEach, expect, it, vi } from 'vitest'
import { ChatClient, displayOrder, newer, withOpenCards } from '../src/lib/client.ts'

const user = { id: 'me', username: 'me', displayName: '我' }
const message = (seq: number, extra: Partial<StoredMessage> = {}): StoredMessage => ({
  seq, id: `m${seq}`, conversationId: 'c', senderId: 'bob', senderKind: 'human', mentions: [], body: { text: String(seq) }, createdAt: seq, ...extra,
})
const task = (updatedAt: number, status: TaskCard['status']): TaskCard => ({ type: 'task', title: 't', status, steps: [], startedAt: 0, updatedAt })

/** 假的服务器：按请求返回历史消息，测试里手动推送事件 */
const server = { messages: [] as StoredMessage[], open: [] as StoredMessage[], members: [] as ConversationSummary['members'], readSeq: 0, posts: [] as [string, any][] }
let socket: { onmessage?: (e: { data: string }) => void; onclose?: (e: { code: number }) => void }
const push = (ev: ClientEvent) => socket.onmessage!({ data: JSON.stringify(ev) })
const summary = (): ConversationSummary => {
  const last = server.messages.at(-1)
  return { id: 'c', kind: 'group', title: '群', notifyMode: 'all', members: server.members, lastSeq: last?.seq ?? 0, lastAt: last?.createdAt ?? 0, readSeq: server.readSeq }
}

beforeEach(() => {
  Object.assign(server, { messages: [1, 2, 3].map((n) => message(n)), open: [], members: [], readSeq: 0, posts: [] })
  vi.stubGlobal('location', { href: 'http://localhost/app/' })
  vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('WebSocket', class { constructor() { socket = this as typeof socket } close() {} })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname, searchParams: q } = new URL(url, 'http://localhost')
    if (init.method === 'POST') {
      server.posts.push([pathname, JSON.parse(String(init.body))])
      return Response.json({ ok: true })
    }
    if (pathname.endsWith('/messages')) return Response.json({ messages: server.messages.filter((m) => m.seq < Number(q.get('before') ?? Infinity)).slice(-50), open: server.open })
    if (pathname === '/api/conversations') return Response.json({ conversations: [summary()] })
    return Response.json({ requests: [], agents: [] })
  })
})

async function connect() {
  const client = new ChatClient({ user })
  await client.start()
  const seqs = () => client.getState().messages.c?.map((m) => m.seq)
  await vi.waitFor(() => expect(seqs()).toEqual(server.messages.slice(-50).map((m) => m.seq)))
  push({ type: 'hello' })
  return { client, seqs, conv: () => client.getState().conversations[0]! }
}

it('未读数跟着服务器的已读位置走，另一台设备读过也会消掉', async () => {
  const { client, conv } = await connect()
  expect(client.unread(conv())).toBe(3)
  push({ type: 'read', conversationId: 'c', seq: 2 })
  expect(client.unread(conv())).toBe(1)
  client.markRead('c')
  client.markRead('c')
  expect(client.unread(conv())).toBe(0)
  expect(server.posts).toEqual([['/api/conversations/c/read', { seq: 3 }]])
  push({ type: 'message', conversationId: 'c', message: message(4) })
  push({ type: 'message', conversationId: 'c', message: message(5, { senderId: 'me' }) })
  expect(client.unread(conv())).toBe(0)
})

it('推送漏了消息时重新拉取，列表始终连续', async () => {
  const { seqs } = await connect()
  server.messages.push(message(4), message(5))
  push({ type: 'message', conversationId: 'c', message: message(5) })
  await vi.waitFor(() => expect(seqs()).toEqual([1, 2, 3, 4, 5]))
})

it('断线太久接不上时只留最新一页，往上翻再补', async () => {
  const { client, seqs } = await connect()
  socket.onclose!({ code: 1006 })
  for (let n = 4; n <= 120; n++) server.messages.push(message(n))
  await vi.waitFor(() => expect(client.getState().connected).toBe(false))
  await new Promise((r) => setTimeout(r, 1100))
  push({ type: 'hello' })
  await vi.waitFor(() => expect(seqs()![0]).toBe(71))
  expect(seqs()).toHaveLength(50)
  expect(await client.loadOlder('c')).toBe(50)
  expect(seqs()![0]).toBe(21)
})

it('晚到的旧进度不会盖掉新的', async () => {
  const { client } = await connect()
  push({ type: 'message', conversationId: 'c', message: message(4, { card: task(1, 'running') }) })
  push({ type: 'card', conversationId: 'c', seq: 4, card: task(3, 'done') })
  push({ type: 'card', conversationId: 'c', seq: 4, card: task(2, 'waiting') })
  expect(client.getState().messages.c!.at(-1)!.card).toMatchObject({ status: 'done' })
  const at = (n: number) => ({ agentId: 'a', status: 'acked' as const, at: n, steps: Array(n).fill({ status: 'pending', at: 0 }) })
  expect(newer(message(1, { deliveries: [at(3)] }), message(1, { deliveries: [at(2)] })).deliveries![0]!.at).toBe(3)
})

it('刷新途中 Bot 上线，不会被刷新拿到的旧状态盖回离线', async () => {
  const bot = (online: boolean) => [{ id: 'a', kind: 'agent' as const, name: 'Bot', online }]
  server.members = bot(false)
  const { client, conv } = await connect()
  await client.refresh()
  const refreshed = client.refresh()
  server.members = bot(true)
  push({ type: 'presence', agentId: 'a', online: true })
  await refreshed
  expect(conv().members[0]!.online).toBe(true)
})

it('成员和设置只推变化：新来的排最后，改名留在原位，走了的去掉，其他不动', async () => {
  const person = (id: string, name = id) => ({ id, kind: 'human' as const, name })
  server.members = [person('me'), person('bob'), person('eve')]
  const { conv } = await connect()
  await vi.waitFor(() => expect(conv().members).toHaveLength(3))
  const change = (c: ConversationChange, conversationId = 'c') => push({ type: 'conversation_changed', conversationId, change: c })
  // 等连上后的那次刷新结束
  await new Promise((r) => setTimeout(r, 20))
  change({ members: [person('zoe')] })
  change({ members: [person('bob', '鲍勃')] })
  change({ left: ['eve'] })
  change({ notifyMode: 'mention' })
  change({ members: [person('x')] }, '不认识的会话')
  expect(conv().members.map((m) => m.name)).toEqual(['me', '鲍勃', 'zoe'])
  expect(conv()).toMatchObject({ title: '群', notifyMode: 'mention', lastSeq: 3 })
})

it('几个 Bot 同时干活：回答待在各自卡片的位置，谁先答完都不挪动别人；中间有人说了话就留在后面', () => {
  const card = (seq: number) => message(seq, { senderKind: 'agent', body: undefined, card: task(1, 'running') })
  const answer = (seq: number, of: number) => message(seq, { senderKind: 'agent', body: { text: '答', task: { seq: of, steps: [], startedAt: 0, endedAt: 1 } } })
  const order = (...list: StoredMessage[]) => displayOrder(list).map((m) => m.seq)
  const start = [message(1), card(2), card(3), card(4)]
  expect(order(...start, answer(5, 4))).toEqual([1, 2, 3, 5])
  expect(order(...start, answer(5, 4), answer(6, 2), answer(7, 3))).toEqual([1, 6, 7, 5])
  expect(order(...start, answer(5, 3), message(6), answer(7, 2), answer(8, 4))).toEqual([1, 5, 6, 7, 8])
  // 它自己先回了句「收到」，结果排在后面；别的 Bot 说话不影响
  const says = (seq: number, senderId: string) => message(seq, { senderKind: 'agent', senderId })
  expect(order(message(1), card(2), says(3, 'bob'), answer(4, 2))).toEqual([1, 3, 4])
  expect(order(message(1), card(2), says(3, 'other'), answer(4, 2))).toEqual([1, 4, 3])
  // 卡片还在更早的历史里，没加载
  expect(order(card(4), answer(5, 2))).toEqual([4, 5])
})

it('翻到前面去的、还没结束的卡片也看得到，状态跟着推送走，加载到那一页后不重复', async () => {
  const early = message(1, { card: task(1, 'running') })
  server.messages = [early, ...Array.from({ length: 59 }, (_, i) => message(i + 2))]
  server.open = [early]
  const { client } = await connect()
  const cards = () => withOpenCards(client.getState(), 'c').filter((m) => m.card).map((m) => (m.card as TaskCard).status)
  expect(cards()).toEqual(['running'])
  push({ type: 'card', conversationId: 'c', seq: 1, card: task(2, 'done') })
  expect(cards()).toEqual(['done'])
  server.messages[0] = message(1, { card: task(2, 'done') })
  await client.loadOlder('c')
  expect(cards()).toEqual(['done'])
})
