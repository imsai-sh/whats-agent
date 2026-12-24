import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { getDefaultAutoSelectFamilyAttemptTimeout, type AddressInfo } from 'node:net'
import { serve } from '@hono/node-server'
import { afterAll, beforeAll, expect, it } from 'vitest'
// @ts-expect-error 部署用的 Worker，纯 JS
import worker from '../../../deploy/mail-relay/worker.js'
import type { Config } from '../src/config.ts'
import { createMailer } from '../src/mail.ts'
import '../src/main.ts'

/** 服务端和发信 Worker 对着跑，只替换 Cloudflare 提供的部分 */
const sent: any[] = []
const env = { RELAY_KEY: 'k/ey+1', MAIL_FROM: 'wake@example.com', EMAIL: { send: async (m: any) => { if (m.to === 'bad@example.com') throw Object.assign(new Error('x'), { code: 'E_REJECTED' }); sent.push(m) } } }
let server: ReturnType<typeof serve>
let port: number

beforeAll(async () => {
  Object.assign(crypto.subtle, { timingSafeEqual: (a: Uint8Array, b: Uint8Array) => timingSafeEqual(a, b) })
  await new Promise<void>((ready) => (server = serve({ fetch: (r) => worker.fetch(r, env), port: 0, hostname: '127.0.0.1' }, (i) => ((port = i.port), ready()))))
})
afterAll(() => server.close())

const mailer = (key: string) => createMailer({ mailUrl: `http://:${encodeURIComponent(key)}@127.0.0.1:${port}`, mailFrom: 'other@example.com' } as Config)
const mail = { to: 'a@example.com', subject: '标题', text: '正文' }

it('密钥正确才发，发件人由 Worker 决定', async () => {
  await mailer('k/ey+1').send(mail)
  expect(sent).toEqual([{ from: { email: 'wake@example.com', name: 'WhatsAgent' }, ...mail }])
  await expect(mailer('wrong').send(mail)).rejects.toMatchObject({ code: '401 unauthorized' })
  await expect(mailer('k/ey+1').send({ ...mail, to: 'bad@example.com' })).rejects.toMatchObject({ code: '502 E_REJECTED' })
  expect(sent).toHaveLength(1)
})

it('Worker 还没设置密钥时，什么都不发', async () => {
  const { status } = await worker.fetch(new Request('http://x', { method: 'POST', headers: { Authorization: 'Bearer undefined' }, body: '{}' }), { ...env, RELAY_KEY: undefined })
  expect(status).toBe(401)
})

it('连不上就重试，对方明确拒绝不重试；一直连不上时报出原因', async () => {
  let requests = 0
  let respond: (n: number) => number | null = () => null
  const flaky = createServer((req, res) => {
    const status = respond(++requests)
    if (status === null) req.socket.destroy()
    else res.writeHead(status).end()
  })
  await new Promise<void>((ready) => flaky.listen(0, '127.0.0.1', ready))
  const { send } = createMailer({ mailUrl: `http://:k@127.0.0.1:${(flaky.address() as AddressInfo).port}`, mailFrom: '' } as Config)

  respond = (n) => (n < 3 ? null : 204)
  await send(mail)
  expect(requests).toBe(3)

  requests = 0
  respond = () => 502
  await expect(send(mail)).rejects.toMatchObject({ code: '502 ' })
  expect(requests).toBe(1)

  requests = 0
  respond = () => null
  await expect(send(mail)).rejects.toMatchObject({ code: expect.stringMatching(/ECONNRESET|UND_ERR_SOCKET/) })
  expect(requests).toBe(3)
  await new Promise((closed) => flaky.close(closed))
  await expect(send(mail)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
})

it('连境外的地址不会只等 250 毫秒', () => {
  expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(3500)
})
