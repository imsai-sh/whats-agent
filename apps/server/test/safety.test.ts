import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sha256 } from '../src/hash.ts'
import { rejects, until, useServer } from './harness.ts'

// 假的苹果接口：记下收到的请求
const calls: { path: string; form: URLSearchParams }[] = []
let appleId = 'apple-1'
const apple = createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    calls.push({ path: req.url!, form: new URLSearchParams(raw) })
    const id = `x.${Buffer.from(JSON.stringify({ sub: appleId })).toString('base64url')}.x`
    res.end(req.url === '/auth/token' ? JSON.stringify({ refresh_token: 'refresh-1', id_token: id }) : '')
  })
})
const appleKey = { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, keyId: 'KEY', teamId: 'TEAM', url: 'http://127.0.0.1:18931' }
beforeAll(() => new Promise<void>((resolve) => void apple.listen(18931, '127.0.0.1', resolve)))
afterAll(() => void apple.close())

const t = useServer({ contactEmail: 'ops@example.com', blockedWords: ['坏词'], review: { email: 'review@example.com', code: '246810' }, appleKey })

describe('举报和拉黑', () => {
  it('举报消息和成员，发邮件通知；邮件里没有原文', async () => {
    const [a, b, c] = [await t.human('A'), await t.human('B'), await t.human('C')]
    const id = await a.group('群', { id: b.id, kind: 'human' })
    const m = await b.send(id, '很难听的话')
    await a.post('/reports', { conversationId: id, seq: m.seq, reason: '骚扰' })
    await a.post('/reports', { conversationId: id, memberId: b.id, reason: '' })
    const rows = await t.app.db.query('SELECT * FROM reports WHERE reporter_id = $1 ORDER BY id', [a.id])
    expect(rows).toMatchObject([{ target_id: b.id, excerpt: '很难听的话', reason: '骚扰' }, { target_id: b.id, excerpt: null, reason: '未说明' }])
    const mails = await until(() => t.sent.filter((x) => x.to === 'ops@example.com').length === 2 && t.sent.filter((x) => x.to === 'ops@example.com'))
    expect(mails[0]!.text).not.toContain('难听')
    // 不在会话里的人、不存在的成员
    await rejects(c.post('/reports', { conversationId: id, seq: m.seq, reason: '' }), /404/)
    await rejects(a.post('/reports', { conversationId: id, memberId: c.id, reason: '' }), /404/)
  })

  it('拉黑后双方不能私聊、搜不到、拉不进群；取消后恢复', async () => {
    const [a, b] = [await t.human('Alice'), await t.human('Bob')]
    const { conversation } = await a.post('/conversations', { kind: 'direct', members: [{ id: b.id, kind: 'human' }] })
    await a.post('/blocks', { userId: b.id })
    expect((await a.get('/blocks')).users.map((u: any) => u.id)).toEqual([b.id])
    await rejects(b.send(conversation.id, '在吗'), /blocked/)
    await rejects(b.group('群', { id: a.id, kind: 'human' }), /blocked/)
    const { username } = (await a.get('/me')).user
    expect((await b.get(`/users/search?q=${username}`)).users).toEqual([])
    await a.delete(`/blocks/${b.id}`)
    await b.send(conversation.id, '在吗')
    await rejects(a.post('/blocks', { userId: a.id }), /invalid/)
  })

  it('不允许的词发不出去', async () => {
    const a = await t.human('Wordy')
    const id = await a.group('群')
    await rejects(a.send(id, '这是坏词'), /objectionable/)
    await rejects(a.post('/conversations', { kind: 'group', title: '坏词', members: [] }), /objectionable/)
    expect((await t.call(`/api/conversations/${id}`, { method: 'PATCH', token: a.token, json: { title: '坏词群' } })).status).toBe(400)
    await a.send(id, '正常')
  })
})

describe('删除账号', () => {
  it('私聊删掉，群交给别人，自己和 Bot 的内容抹掉，登录失效', async () => {
    const [a, b] = [await t.human('Gone'), await t.human('Stay')]
    const bot = await a.bot('custom', { name: '小助手' })
    const id = await a.group('一起', { id: b.id, kind: 'human' }, bot)
    const alone = await a.group('只有我')
    const { conversation: direct } = await a.post('/conversations', { kind: 'direct', members: [{ id: b.id, kind: 'human' }] })
    await a.send(id, '我的秘密')
    await bot.say(id, 'Bot 的秘密')
    await b.send(id, 'B 的话')
    await t.app.db.run("INSERT INTO attachments (id, conversation_id, uploader, data, created_at) VALUES ('f_gone', $1, $2, 'x', 1)", [id, a.id])
    await b.connect()
    await a.delete('/me')

    await rejects(a.get('/me'), /401/)
    await expect(bot.poll()).rejects.toThrow(/401/)
    for (const [table, column, value] of [['users', 'id', a.id], ['agents', 'owner_id', a.id], ['attachments', 'uploader', a.id], ['conversations', 'id', alone], ['conversations', 'id', direct.id], ['members', 'member_id', a.id]]) {
      expect(await t.app.db.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [value]), table).toEqual([])
    }
    const [left] = await b.conversations()
    expect(left!.members.map((m) => m.id)).toEqual([b.id])
    const all = JSON.stringify(await b.messages(id))
    expect(all).toContain('B 的话')
    expect(all).not.toMatch(/秘密|Gone|小助手/)
    // 群主换成了留下的人
    await b.delete(`/conversations/${id}`)
    b.close()
    // 同一个邮箱可以重新注册
    await t.app.db.run('DELETE FROM login_codes')
    const { challenge } = await t.api('/auth/email/request', { method: 'POST', json: { email: a.email } })
    expect((await t.api('/auth/email/verify', { method: 'POST', json: { email: a.email, challenge, code: t.codeFor(a.email) } })).user.id).not.toBe(a.id)
  })

  it('用苹果账号登录的，先撤销苹果的授权；换了别的苹果账号来确认就不删', async () => {
    const a = await t.human('Fruit')
    await t.app.db.run("UPDATE users SET apple_id = 'apple-1' WHERE id = $1", [a.id])
    expect((await a.get('/me')).appleRevoke).toBe(true)
    const remove = () => t.api('/me', { method: 'DELETE', token: a.token, json: { appleCode: 'code-1' } })
    appleId = 'someone-else'
    await rejects(remove(), /wrong_apple/)
    await a.get('/me')
    appleId = 'apple-1'
    calls.length = 0
    await remove()
    expect(calls.map((c) => [c.path, c.form.get('code') ?? c.form.get('token')])).toEqual([['/auth/token', 'code-1'], ['/auth/revoke', 'refresh-1']])
    await rejects(a.get('/me'), /401/)
  })
})

describe('审核用的演示账号', () => {
  const login = async () => {
    await t.app.db.run('DELETE FROM login_codes WHERE email_hash = $1', [sha256('review@example.com')])
    const { challenge } = await t.api('/auth/email/request', { method: 'POST', json: { email: 'review@example.com' } })
    const { token } = await t.api('/auth/email/verify', { method: 'POST', json: { email: 'review@example.com', challenge, code: '246810' } })
    return (path: string, method = 'GET', json?: unknown) => t.api(path, { method, token, ...(json ? { json } : {}) })
  }

  it('固定验证码登录，不发信；Bot 会回复、跑任务、请人批准；删了账号能重新来', async () => {
    const api = await login()
    expect(t.sent.some((m) => m.to === 'review@example.com')).toBe(false)
    const { conversations } = await api('/conversations')
    expect(conversations).toHaveLength(3)
    const chat = conversations.find((c: any) => c.kind === 'direct' && c.members.some((m: any) => m.name === '演示工程师')).id
    const send = (text: string) => api(`/conversations/${chat}/messages`, 'POST', { id: `m_${crypto.randomUUID()}`, text })
    const messages = async () => (await api(`/conversations/${chat}/messages`)).messages as any[]
    await send('hello')
    await until(async () => (await messages()).filter((m) => m.senderKind === 'agent').length === 2)
    await send('deploy')
    const ask = await until(async () => (await messages()).find((m) => m.card?.type === 'decision'), 12_000)
    await api(`/conversations/${chat}/messages/${ask.seq}/decision`, 'POST', { choice: 'deny' })
    await until(async () => (await messages()).find((m) => m.card?.type === 'task' && m.card.status === 'stopped'), 8000)

    await api('/me', 'DELETE')
    const again = await login()
    expect((await again('/conversations')).conversations).toHaveLength(3)
  })
})
