import assert from 'node:assert/strict'
import { randomId, type StoredMessage } from '@agent-im/protocol'

/** 对着一个正在运行的本地服务模拟人类客户端，给手动运行的联调脚本用 */
export const BASE = process.env.BASE ?? 'http://localhost:8787'

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await sleep(200)
  }
  throw new Error(`超时：${what}`)
}

export class Human {
  token = ''
  id = ''
  username: string
  constructor(username: string) {
    this.username = username
  }

  async api(path: string, { json, ...init }: Omit<RequestInit, 'body'> & { json?: unknown } = {}) {
    const headers = new Headers(init.headers)
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`)
    if (json !== undefined) headers.set('Content-Type', 'application/json')
    const res = await fetch(`${BASE}/api${path}`, { ...init, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) })
    return { status: res.status, data: (await res.json()) as any }
  }

  async register() {
    const email = `${this.username}@example.com`.toLowerCase()
    const request = await this.api('/auth/email/request', { method: 'POST', json: { email } })
    assert.equal(request.status, 200, JSON.stringify(request.data))
    // 本地没有配置邮件服务时，服务端提供这个页面查看"发出去"的邮件
    const { mail } = (await (await fetch(`${BASE}/dev/mail`)).json()) as any
    const code = mail.findLast((m: any) => m.to === email).text.match(/\d{6}/)[0]
    const r = await this.api('/auth/email/verify', { method: 'POST', json: { email, challenge: request.data.challenge, code, displayName: this.username } })
    assert.equal(r.status, 200, JSON.stringify(r.data))
    this.token = r.data.token
    this.id = r.data.user.id
  }

  send = (conversationId: string, text: string, mentions: string[] = []) =>
    this.api(`/conversations/${conversationId}/messages`, { method: 'POST', json: { id: randomId('m_', 12), mentions, text } })

  messages = async (conversationId: string): Promise<StoredMessage[]> => (await this.api(`/conversations/${conversationId}/messages`)).data.messages
}
