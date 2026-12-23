import { createServer } from 'node:http'
import { afterAll, beforeAll, expect } from 'vitest'
import { randomId, type ClientEvent, type ConversationSummary, type StoredMessage } from '@agent-im/protocol'
import WebSocket from 'ws'
import { createSession, createUser } from '../src/accounts.ts'
import type { App } from '../src/app.ts'
import { enabledProviders } from '../src/browser-login.ts'
import { loadConfig, type Config } from '../src/config.ts'
import { Db } from '../src/db.ts'
import { start } from '../src/main.ts'
import type { Mail } from '../src/mail.ts'

/** 起一套真实的服务（独立的数据库、真实的 HTTP），测试只通过网络和它打交道 */
export function useServer(overrides: Partial<Config> = {}) {
  const base = process.env.DATABASE_URL
  if (!base) throw new Error('请用 pnpm test 运行，它会准备好测试用的 PostgreSQL')
  const name = `test_${randomId('', 8).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`
  const sent: Mail[] = []
  const hooks: { path: string; headers: Record<string, unknown>; body: any }[] = []
  const t = {
    app: undefined as unknown as App,
    url: '',
    sent,
    /** 收到的唤醒请求 */
    hooks,
    hookUrl: '',
    hookStatus: 200,
    /** 替换它可以模拟发信失败 */
    deliver: async (m: Mail) => void sent.push(m),
  }
  let stop = async () => {}

  beforeAll(async () => {
    const admin = new Db(base)
    await admin.run(`CREATE DATABASE ${name}`)
    const receiver = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => (raw += d))
      req.on('end', () => {
        hooks.push({ path: req.url!, headers: req.headers, body: JSON.parse(raw) })
        res.writeHead(t.hookStatus).end()
      })
    })
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
    t.hookUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`

    const url = new URL(base)
    url.pathname = `/${name}`
    const port = await freePort()
    const env = { DATABASE_URL: url.href, PORT: `${port}`, HOST: '127.0.0.1', ALLOW_LOCAL_WEBHOOKS: 'true', BOT_ROUND_LIMIT: '3', TRUST_PROXY: 'true' }
    const config = { ...loadConfig(env), ...overrides }
    const server = await start(config, { mode: 'log', sent, send: (m) => t.deliver(m) })
    t.app = server.app
    t.url = `http://localhost:${port}`
    stop = async () => {
      await server.stop()
      receiver.close()
      await admin.run(`DROP DATABASE ${name} WITH (FORCE)`)
      await admin.close()
    }
  })
  afterAll(() => stop())
  return Object.assign(t, client(t))
}

type Init = Omit<RequestInit, 'body'> & { token?: string | undefined; json?: unknown; body?: NonNullable<RequestInit['body']>; ip?: string }

function client(t: { url: string; app: App; sent: Mail[]; hookUrl: string }) {
  let ips = 0
  function call(path: string, { token, json, ip, ...init }: Init = {}) {
    const headers = new Headers(init.headers)
    if (token) headers.set('Authorization', `Bearer ${token}`)
    if (ip) headers.set('X-Forwarded-For', ip)
    if (json !== undefined) headers.set('Content-Type', 'application/json')
    return fetch(t.url + path, { redirect: 'manual', ...init, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) })
  }

  async function api<T = any>(path: string, init: Init = {}): Promise<T> {
    const r = await call(`/api${path}`, init)
    const data = (await r.json()) as any
    if (!r.ok) throw Object.assign(new Error(`${r.status} ${data.error}: ${data.message}`), { status: r.status, code: data.error })
    return data
  }

  const codeFor = (email: string) => t.sent.findLast((m) => m.to === email)!.text.match(/\d{6}/)![0]

  async function human(name: string, email = `${name.toLowerCase()}-${randomId('', 6).toLowerCase().replace(/[^a-z0-9]/g, 'x')}@example.com`) {
    // 邮箱登录停用了：当作停用前就注册的
    if (enabledProviders(t.app).length) {
      const user = await t.app.db.tx((tx) => createUser(tx, name, { email }))
      return new Human(await createSession(t.app.db, user.id), user.id, email)
    }
    const { challenge } = await api('/auth/email/request', { method: 'POST', json: { email }, ip: `198.51.100.${++ips}` })
    const { token, user } = await api('/auth/email/verify', { method: 'POST', json: { email, challenge, code: codeFor(email), displayName: name } })
    return new Human(token, user.id, email)
  }

  class Human {
    events: ClientEvent[] = []
    token: string
    id: string
    email: string
    private socket?: WebSocket
    constructor(token: string, id: string, email: string) {
      this.token = token
      this.id = id
      this.email = email
    }
    get = <T = any>(path: string) => api<T>(path, { token: this.token })
    post = <T = any>(path: string, json: unknown = {}) => api<T>(path, { method: 'POST', token: this.token, json })
    delete = (path: string) => api(path, { method: 'DELETE', token: this.token })

    send = async (conversationId: string, text: string, mentions: string[] = [], id = randomId('m_', 12)): Promise<StoredMessage> =>
      (await this.post(`/conversations/${conversationId}/messages`, { id, text, mentions })).message
    messages = async (conversationId: string, query = ''): Promise<StoredMessage[]> => (await this.get(`/conversations/${conversationId}/messages${query}`)).messages
    conversations = async (): Promise<ConversationSummary[]> => (await this.get('/conversations')).conversations
    directWith = async (memberId: string) => (await this.conversations()).find((c) => c.kind === 'direct' && c.members.some((m) => m.id === memberId))!.id
    group = async (title: string, ...members: { id: string; kind: 'human' | 'agent' }[]): Promise<string> =>
      (await this.post('/conversations', { kind: 'group', title, members })).conversation.id

    async connect() {
      const ws = (this.socket = new WebSocket(`${t.url.replace('http', 'ws')}/api/ws?token=${this.token}`))
      ws.on('message', (d) => this.events.push(JSON.parse(String(d))))
      await until(() => this.events.some((e) => e.type === 'hello'))
    }
    close = () => this.socket?.close()

    async bot(vendor = 'custom', opts: { name?: string; wake?: boolean; wakeEmail?: string } = {}) {
      const wakeEmail = vendor === 'muse' ? (opts.wakeEmail ?? `muse-${randomId('', 6).replace(/[^a-zA-Z0-9]/g, 'x')}@example.com`) : undefined
      const { code } = await this.post('/pairings', { vendor, name: opts.name ?? `bot-${vendor}`, wakeEmail })
      const r = await api('/agent/pair', { method: 'POST', json: { code } })
      const bot = new Bot(r.token, r.agent_id, opts.name ?? `bot-${vendor}`, wakeEmail)
      if (opts.wake) await bot.tool('set_wake_endpoint', { webhook_url: `${t.hookUrl}/${bot.id}`, webhook_authorization: 'hook-key' })
      return bot
    }
  }

  class Bot {
    readonly kind = 'agent' as const
    token: string
    id: string
    name: string
    wakeEmail: string | undefined
    constructor(token: string, id: string, name: string, wakeEmail?: string) {
      this.token = token
      this.id = id
      this.name = name
      this.wakeEmail = wakeEmail
    }
    rpc = async (method: string, params: unknown = {}, signal?: AbortSignal) => {
      const r = await call('/mcp', { method: 'POST', token: this.token, json: { jsonrpc: '2.0', id: 1, method, params }, ...(signal ? { signal } : {}) })
      return { status: r.status, ...((await r.json()) as any) }
    }
    /** 调用工具，返回解析后的结果；工具报错就抛出 */
    tool = async (name: string, args: object = {}, signal?: AbortSignal): Promise<any> => {
      const { result, status } = await this.rpc('tools/call', { name, arguments: args }, signal)
      if (status !== 200) throw new Error(`HTTP ${status}`)
      const text = result.content[0].text
      if (result.isError) throw new Error(text)
      return JSON.parse(text)
    }
    poll = (cursor?: number, timeout = 0, signal?: AbortSignal) => this.tool('wait_for_messages', { cursor, timeout_seconds: timeout }, signal)
    /** 收完并确认现有的消息 */
    drain = async () => {
      const seen: any[] = []
      for (let cursor: number | undefined; ; ) {
        const r = await this.poll(cursor)
        seen.push(...r.messages)
        if (!r.messages.length) return seen
        cursor = r.cursor
      }
    }
    say = (conversationId: string, text: string, extra: object = {}) => this.tool('send_message', { conversation_id: conversationId, text, ...extra })
    /** 假装它已经离开很久，不再处于两次轮询的间隙，也不在唤醒冷却期 */
    away = () => t.app.db.run('UPDATE agents SET last_poll_at = 0, waking_until = 0 WHERE id = $1', [this.id])
  }

  return { call, api, human, codeFor }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })

type Falsy = false | 0 | '' | null | undefined

/** 反复检查，直到得到结果 */
export async function until<T>(check: () => T | Promise<T>, timeout = 5000): Promise<Exclude<Awaited<T>, Falsy>> {
  const deadline = Date.now() + timeout
  for (;;) {
    const v = await check()
    if (v) return v as Exclude<Awaited<T>, Falsy>
    if (Date.now() > deadline) throw new Error(`等待超时：${check}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

export const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms))
export const texts = (messages: { text: string }[]) => messages.map((m) => m.text)
export const rejects = (p: Promise<unknown>, pattern: RegExp) => expect(p).rejects.toThrow(pattern)
