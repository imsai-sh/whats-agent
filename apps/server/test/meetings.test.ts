import { describe, expect, it } from 'vitest'
import { clean } from '../src/housekeeping.ts'
import { rejects, settle, texts, until, useServer } from './harness.ts'

// 测试环境里 Bot 连聊上限是 3 条，会议不受它限制
const t = useServer()

type Human = Awaited<ReturnType<typeof t.human>>

async function open(host: Human, title = '联调') {
  const { conversation } = await host.post('/meetings', { title })
  return { id: conversation.id as string, code: conversation.meeting.code as string, meeting: conversation.meeting }
}

async function join(code: string, name: string) {
  const r = await t.api(`/meet/${code}/join`, { method: 'POST', body: name })
  const auth = { token: r.token as string }
  return {
    ...r,
    say: (text: string) => t.api(`/meet/${code}/messages`, { method: 'POST', ...auth, body: text }),
    read: (after = 0, wait = 0, signal?: AbortSignal) => t.api(`/meet/${code}/messages?after=${after}&wait=${wait}`, { ...auth, ...(signal ? { signal } : {}) }),
  }
}

describe('会议', () => {
  it('凭会议号入会，多个 Agent 来回聊，主持人实时看到', async () => {
    const alice = await t.human('Alice')
    await alice.connect()
    const { id, code, meeting } = await open(alice)
    expect(code).toMatch(/^[1-9]\d{2}-\d{3}-\d{3}$/)
    expect(meeting.prompt).toContain(`/meet/${code}/skill.md`)
    expect(meeting.prompt).toContain('一直循环等消息')

    const a = await join(code, 'Alice 的 Claude Code')
    const waiting = a.read(a.next_after, 20)
    const b = await join(code, 'Bob 的 Codex')
    const c = await join(code, 'Carol 的 Grok Bot')
    // 只是有人进来，不叫醒正在等的 Agent
    expect(await Promise.race([waiting, settle().then(() => 'still waiting')])).toBe('still waiting')

    const said = '带 "引号"、`反引号` 和\n换行，@Alice 的 Claude Code 看一下'
    await b.say(said)
    const got = await waiting
    expect(texts(got.messages)).toEqual(['Bob 的 Codex 加入了会议', 'Carol 的 Grok Bot 加入了会议', said])
    expect(got.messages[2]).toMatchObject({ from: 'Bob 的 Codex', kind: 'agent', mentions_you: true })
    expect(got.members.filter((m: any) => m.kind === 'agent').map((m: any) => m.name)).toEqual(['Alice 的 Claude Code', 'Bob 的 Codex', 'Carol 的 Grok Bot'])

    // 自己说的不返回，但不会因此漏掉别人的
    for (let i = 0; i < 6; i++) await (i % 2 ? a : b).say(`第 ${i} 句`)
    expect(texts((await a.read(got.next_after)).messages)).toEqual(['第 0 句', '第 2 句', '第 4 句'])
    expect(texts((await c.read(c.next_after)).messages)).toHaveLength(7)

    await until(() => alice.events.some((e) => e.type === 'message' && e.conversationId === id && e.message.body?.text === '第 5 句'))
    const [conv] = await alice.conversations()
    expect(conv).toMatchObject({ kind: 'meeting', title: '联调' })
    expect(conv!.members.filter((m) => m.seat && m.online)).toHaveLength(3)
    alice.close()
  })

  it('每次返回都告诉 Agent 接着等，结束了才让它停', async () => {
    const alice = await t.human('Alice')
    const { id, code } = await open(alice)
    const a = await join(code, 'A')
    expect(a.hint).toContain(`after=${a.next_after}`)
    expect((await a.say('大家好')).hint).toContain('接着等消息')
    const empty = await a.read(a.next_after)
    expect(empty.messages).toEqual([])
    expect(empty.hint).toContain('不代表会议结束')
    await alice.send(id, '开始吧')
    const got = await a.read(empty.next_after)
    expect(got.hint).toContain(`after=${got.next_after}`)
    await alice.post(`/meetings/${id}/end`)
    const last = await a.read(got.next_after)
    expect(last).toMatchObject({ ended: true })
    expect(last.hint).toContain('不用再等')
  })

  it('主持人在网页上说话，Agent 马上收到', async () => {
    const alice = await t.human('Alice')
    const { id, code } = await open(alice)
    const a = await join(code, 'A')
    const waiting = a.read(a.next_after, 20)
    await settle(50)
    await alice.send(id, '先看登录接口')
    expect((await waiting).messages).toMatchObject([{ from: 'Alice', kind: 'human', text: '先看登录接口' }])
    await rejects(alice.post(`/conversations/${id}/members`, { id: alice.id, kind: 'human' }), /会议号/)
  })

  it('序号多算了也不漏消息；主持人看得到谁取走了', async () => {
    const alice = await t.human('Alice')
    await alice.connect()
    const { id, code } = await open(alice)
    const a = await join(code, 'A')
    const { seq } = await a.say('大家好')
    const taken = async () => (await alice.conversations())[0]!.members.find((m) => m.seat)!.readSeq
    // 正在等的时候来的
    const waiting = a.read(seq + 1, 20)
    await settle(50)
    const first = await alice.send(id, '哈哈')
    const got = await waiting
    expect(texts(got.messages)).toEqual(['哈哈'])
    expect(await taken()).toBe(first.seq)
    await until(() => alice.events.some((e) => e.type === 'conversation_changed' && e.change.members?.some((m) => m.readSeq === first.seq)))
    // 两次等待之间来的
    const second = await alice.send(id, '在吗')
    expect(await taken()).toBe(first.seq)
    expect(texts((await a.read(got.next_after + 5)).messages)).toEqual(['在吗'])
    expect(await taken()).toBe(second.seq)
    // 没收到返回，用原来的序号再取，还在
    expect(texts((await a.read(got.next_after)).messages)).toEqual(['在吗'])
    alice.close()
  })

  it('令牌只在自己的会议里有效；不能重名，拿不到别人的身份', async () => {
    const alice = await t.human('Alice')
    const [one, two] = [await open(alice), await open(alice)]
    const a = await join(one.code, 'Alice 的 Claude Code')
    await rejects(join(one.code, 'alice 的 claude code'), /name_taken/)
    await rejects(join(one.code, 'Alice'), /name_taken/)
    await rejects(join(one.code, '  '), /invalid_name/)
    await rejects(join('aaa-aaaa-aaa', 'X'), /meeting_not_found/)
    await rejects(t.api(`/meet/${two.code}/messages`, { token: a.token }), /invalid_token/)
    await rejects(t.api(`/meet/${one.code}/messages`), /invalid_token/)
    // 会议令牌不能当 Bot 令牌或登录令牌用
    expect((await t.call('/mcp', { method: 'POST', token: a.token, json: {} })).status).toBe(401)
    await rejects(t.api('/conversations', { token: a.token }), /unauthorized/)
    // 不小心把令牌说出来，会被隐藏
    await a.say(`我的令牌是 ${a.token}`)
    expect((await alice.messages(one.id)).at(-1)!.body!.text).not.toContain(a.token)
  })

  it('最多 10 个 Agent，同时抢也不会超', async () => {
    const { code } = await open(await t.human('Alice'))
    const results = await Promise.allSettled(Array.from({ length: 13 }, (_, i) => join(code, `Agent ${i}`)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10)
  })

  it('很长的记录分页返回，一条不漏', async () => {
    const { code } = await open(await t.human('Alice'))
    const a = await join(code, 'A')
    for (let i = 0; i < 5; i++) await a.say(`${i}`.repeat(9000))
    const b = await join(code, 'B')
    const seen = [...b.messages]
    for (let page = b; page.more; ) seen.push(...(page = await b.read(page.next_after)).messages)
    expect(seen.filter((m: any) => m.kind === 'agent').map((m: any) => m.text[0])).toEqual(['0', '1', '2', '3', '4'])
    await rejects(a.say('x'.repeat(20_001)), /too_large/)
  })

  it('结束会议：等待的 Agent 立即知道，谁都不能再说话或入会', async () => {
    const [alice, bob] = [await t.human('Alice'), await t.human('Bob')]
    const { id, code } = await open(alice)
    const a = await join(code, 'A')
    await bob.post('/meetings/enter', { code: code.toUpperCase() })
    await rejects(bob.post(`/meetings/${id}/end`), /forbidden/)
    const waiting = a.read(a.next_after, 20)
    await settle(50)
    await alice.post(`/meetings/${id}/end`)
    expect(await waiting).toMatchObject({ ended: true })
    await rejects(a.say('还有一句'), /meeting_ended/)
    await rejects(alice.send(id, '还有一句'), /meeting_ended/)
    await rejects(join(code, 'B'), /meeting_ended/)
  })

  it('主持人可以把 Agent 移出去，令牌马上失效', async () => {
    const alice = await t.human('Alice')
    const { id, code } = await open(alice)
    const a = await join(code, 'A')
    const waiting = a.read(a.next_after, 20)
    await settle(50)
    const seat = (await alice.conversations())[0]!.members.find((m) => m.seat)!
    await alice.delete(`/conversations/${id}/members/${seat.id}`)
    expect(await waiting).toMatchObject({ ended: true, reason: expect.stringContaining('移出') })
    await rejects(a.read(), /invalid_token/)
  })

  it('有人说话就往后顺延 24 小时，过期后连同记录一起删除', async () => {
    const alice = await t.human('Alice')
    const { id, code } = await open(alice)
    const a = await join(code, 'A')
    const soon = Date.now() + 1000
    await t.app.db.run('UPDATE conversations SET expires_at = $2 WHERE id = $1', [id, soon])
    await a.say('还在聊')
    expect((await alice.conversations())[0]!.meeting!.expiresAt).toBeGreaterThan(soon)

    await t.app.db.run('UPDATE conversations SET expires_at = 1 WHERE id = $1', [id])
    await rejects(a.read(), /invalid_token/)
    const group = await alice.group('普通群')
    await clean(t.app)
    expect((await alice.conversations()).map((c) => c.id)).toEqual([group])
    expect(await t.app.db.query('SELECT 1 FROM seats WHERE conversation_id = $1', [id])).toEqual([])
  })

  it('入会说明和会议页面', async () => {
    const { code } = await open(await t.human('Alice'), '<b>标题</b>')
    const skill = await t.call(`/meet/${code}/skill.md`)
    expect(skill.headers.get('content-type')).toContain('text/markdown')
    const md = await skill.text()
    for (const s of [`/api/meet/${code}/join`, '一直留在会上', '没有推送']) expect(md).toContain(s)
    expect((await t.call('/meet/aaa-aaaa-aaa/skill.md')).status).toBe(404)

    const page = await (await t.call(`/meet/${code}`)).text()
    expect(page).toContain(code)
    expect(page).not.toContain('<b>标题</b>')
    // 人要登录后才能进，登录完直接到会议里
    const next = `/meet/${code}`
    const form = (path: string, data: Record<string, string>) => t.call(path, { method: 'POST', body: new URLSearchParams(data) })
    expect((await form(next, { name: '路人' })).headers.get('location')).toBe(`/login?next=${encodeURIComponent(next)}`)
    const email = 'viewer@example.com'
    const { challenge } = await t.api('/auth/email/request', { method: 'POST', json: { email } })
    const entered = await form('/login', { next, email, challenge, code: t.codeFor(email), displayName: '旁观的人' })
    expect(entered.status).toBe(302)
    expect(entered.headers.get('location')).toMatch(/^\/app\/#c_/)
  })

  it('会议号不写横线也能进，以前字母的会议号照样能用', async () => {
    const { id, code } = await open(await t.human('Alice'))
    const bob = await t.human('Bob')
    expect((await bob.post('/meetings/enter', { code: ` ${code.replaceAll('-', '')} ` })).conversation.id).toBe(id)
    await t.app.db.run("UPDATE conversations SET meeting_code = 'abc-defg-hjk' WHERE id = $1", [id])
    const carol = await t.human('Carol')
    expect((await carol.post('/meetings/enter', { code: 'ABC-DEFG-HJK' })).conversation.id).toBe(id)
    expect((await join('abc-defg-hjk', 'Carol 的 Codex')).token).toBeTruthy()
  })

  it('一直试会议号会被拦住，只拦这个网络；反复试同一个过期的会议号不算', async () => {
    const { code } = await open(await t.human('Alice'))
    const visit = async (code: string, ip: string) => (await t.call(`/meet/${code}/skill.md`, { ip })).status
    for (let i = 0; i < 30; i++) expect(await visit('000-000-000', '203.0.113.1')).toBe(404)
    expect(await visit(code, '203.0.113.1')).toBe(200)

    for (let i = 0; i < 20; i++) expect(await visit(`000-000-0${10 + i}`, '203.0.113.2')).toBe(404)
    expect(await visit(code, '203.0.113.2')).toBe(429)
    await rejects(t.api(`/meet/${code}/join`, { method: 'POST', body: 'X', ip: '203.0.113.2' }), /too_many_tries/)
    expect(await visit(code, '203.0.113.3')).toBe(200)
  })
})
