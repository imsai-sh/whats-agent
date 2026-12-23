import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { createServer } from 'node:http2'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { settle, until, useServer } from './harness.ts'

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })

/** 假的苹果推送服务 */
const pushes: { device: string; headers: Record<string, any>; body: any }[] = []
let reply = { status: 200, reason: '' }
const apple = createServer()
apple.on('stream', (stream, headers) => {
  let raw = ''
  stream.on('data', (d) => (raw += d))
  stream.on('end', () => {
    pushes.push({ device: headers[':path']!.split('/').at(-1)!, headers, body: JSON.parse(raw) })
    stream.respond({ ':status': reply.status })
    stream.end(reply.reason ? JSON.stringify({ reason: reply.reason }) : '')
  })
})
await new Promise<void>((resolve) => apple.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${(apple.address() as { port: number }).port}`
const t = useServer({ apns: { key: privateKey, keyId: 'KEY', teamId: 'TEAM', url } })
afterAll(() => void apple.close())

type Human = Awaited<ReturnType<typeof t.human>>
let n = 0
async function phone(h: Human) {
  const token = (++n).toString(16).padStart(64, '0')
  expect(await h.post('/me/device', { token, sandbox: false })).toEqual({ push: true })
  return token
}
const to = (device: string) => pushes.filter((p) => p.device === device)
const QUIET = 1500

beforeEach(() => {
  pushes.length = 0
  reply = { status: 200, reason: '' }
})

describe('推送到手机', () => {
  it('别人发来的消息会推送，带未读数和会话；自己发的不推', async () => {
    const [alice, bob] = [await t.human('Alice'), await t.human('Bob')]
    const [a, b] = [await phone(alice), await phone(bob)]
    const id = await alice.group('周末', { id: bob.id, kind: 'human' })
    await alice.send(id, '**第一句**\n```js\nx\n```')
    await alice.send(id, '第二句')
    await until(() => to(b).length === 2)
    const got = to(b).find((p) => p.body.aps.alert.body === '第一句 x')!
    expect(got.body).toMatchObject({ conversation: id, aps: { alert: { title: 'Alice · 周末' }, badge: 2, sound: 'default', 'thread-id': id } })
    expect(got.headers).toMatchObject({ 'apns-topic': 'com.wsw.whatsagent', 'apns-push-type': 'alert' })
    expect(to(a)).toEqual([])

    const [head, claims, signature] = got.headers.authorization.replace('bearer ', '').split('.')
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY' })
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString()).iss).toBe('TEAM')
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key: createPublicKey(publicKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))).toBe(true)
  })

  it('正在别处看着这个会话，手机不响', async () => {
    const [alice, bob] = [await t.human('Alice'), await t.human('Bob')]
    const b = await phone(bob)
    const id = await alice.group('g', { id: bob.id, kind: 'human' })
    const m = await alice.send(id, '你好')
    await bob.post(`/conversations/${id}/read`, { seq: m.seq })
    await settle(QUIET)
    expect(to(b)).toEqual([])
  })

  it('要拿主意的只推给主人，任务进度不推', async () => {
    const [alice, bob] = [await t.human('Alice'), await t.human('Bob')]
    const [a, b] = [await phone(alice), await phone(bob)]
    const bot = await alice.bot('custom', { name: '小助手' })
    const id = await alice.group('上线', { id: bob.id, kind: 'human' }, bot)
    await bot.tool('update_task', { conversation_id: id, key: 't', title: '部署', status: 'running', steps: [] })
    await bot.tool('request_decision', { conversation_id: id, key: 'r', timeout_seconds: 0, title: '要清空数据库吗', options: [{ id: 'y', label: '好' }, { id: 'n', label: '不行' }] })
    await until(() => to(a).length)
    await settle(QUIET)
    expect(to(a).map((p) => p.body.aps.alert)).toEqual([{ title: '小助手 · 上线', body: '等你决定：要清空数据库吗' }])
    expect(to(b)).toEqual([])
  })

  it('会议里点到名才响', async () => {
    const alice = await t.human('Alice')
    const a = await phone(alice)
    const { conversation } = await alice.post('/meetings', { title: '联调' })
    const { code } = conversation.meeting
    const seat = await t.api(`/meet/${code}/join`, { method: 'POST', body: 'Codex' })
    const say = (body: string) => t.api(`/meet/${code}/messages`, { method: 'POST', token: seat.token, body })
    await say('我先看看')
    await say('@Alice 你来定')
    await until(() => to(a).length)
    await settle(QUIET)
    expect(to(a).map((p) => p.body.aps.alert.body)).toEqual(['@Alice 你来定'])
  })

  it('退出登录、换账号、App 被删后都不再推给原来的人', async () => {
    const [alice, bob, carol] = [await t.human('Alice'), await t.human('Bob'), await t.human('Carol')]
    const id = await alice.group('g', { id: bob.id, kind: 'human' }, { id: carol.id, kind: 'human' })
    const devices = () => t.app.db.query('SELECT token, user_id FROM devices WHERE user_id = ANY($1)', [[bob.id, carol.id]])
    const token = await phone(bob)
    await carol.post('/me/device', { token })
    expect(await devices()).toEqual([{ token, user_id: carol.id }])

    reply = { status: 410, reason: 'Unregistered' }
    await alice.send(id, '在吗')
    await until(async () => !(await devices()).length)
    expect(to(token)).toHaveLength(1)

    await phone(bob)
    await bob.post('/auth/logout')
    expect(await devices()).toEqual([])
    await expect(carol.post('/me/device', { token: '../x' })).rejects.toThrow(/invalid_device/)
  })
})
