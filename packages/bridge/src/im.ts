import type { Vendor } from '@agent-im/protocol'
import { computer, machineId, machineName } from './host.ts'

/** WhatsAgent 服务端的客户端：用接入码换令牌、调用 MCP 工具 */

export type Fetch = typeof globalThis.fetch

export interface Account {
  server: string
  token: string
  agentId: string
  name: string
}

/** 令牌失效：主人在 WhatsAgent 里移除了这个 Agent */
export class Revoked extends Error {}
/** 服务端明确拒绝了这次操作，重试也没用 */
export class Rejected extends Error {}

export async function pair(fetch: Fetch, server: string, code: string, vendor: Vendor): Promise<Account> {
  const r = await fetch(`${server}/api/agent/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, vendor, host: await computer() }),
    signal: AbortSignal.timeout(20_000),
  })
  const data = (await r.json().catch(() => ({}))) as { token?: string; agent_id?: string; name?: string; message?: string }
  if (!r.ok || !data.token) throw new Rejected(data.message ?? `接入失败（HTTP ${r.status}）`)
  return { server, token: data.token, agentId: data.agent_id!, name: data.name! }
}

/** Orca 的 Bot 自己连 WhatsAgent，要主人授权。先记下这个接入码是给这台机器上哪个 Bot 的，接好后就知道它在哪 */
export async function place(fetch: Fetch, server: string, code: string, id: string): Promise<void> {
  const r = await fetch(`${server}/api/agent/place`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, id, name: await machineName(), device: await machineId() }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!r.ok) throw new Rejected(((await r.json().catch(() => ({}))) as { message?: string }).message ?? `接入失败（HTTP ${r.status}）`)
}

/** 工具返回的一段内容 */
export type Content = { type: 'text'; text: string } | { type: 'image'; data: string } | { type: 'resource'; resource: { blob: string } }

export class Im {
  private fetch: Fetch
  private account: Account
  constructor(fetch: Fetch, account: Account) {
    this.fetch = fetch
    this.account = account
  }

  async raw(name: string, args: object, signal?: AbortSignal, timeoutMs = 75_000): Promise<Content[]> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const r = await this.fetch(`${this.account.server}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${this.account.token}`,
        'X-Agent-Machine': encodeURIComponent(await machineName()), 'X-Agent-Machine-Id': await machineId(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (r.status === 401) throw new Revoked('已在 WhatsAgent 里被移除')
    if (!r.ok) throw new Error(`服务器返回 HTTP ${r.status}`)
    const { result, error } = (await r.json()) as { result?: { content: Content[]; isError?: boolean }; error?: { message: string } }
    if (!result) throw new Rejected(error?.message ?? '服务器返回的内容不正确')
    if (result.isError) throw new Rejected((result.content[0] as { text: string }).text)
    return result.content
  }

  async call<T = unknown>(name: string, args: object = {}, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    const [first] = await this.raw(name, args, signal, timeoutMs)
    return JSON.parse((first as { text: string }).text)
  }

  /** 网络断开或服务器重启时一直重试，直到成功、被明确拒绝或取消。只用于重复调用也没问题的操作 */
  async insist<T = unknown>(name: string, args: object, signal?: AbortSignal): Promise<T> {
    for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        return await this.call<T>(name, args, signal)
      } catch (e) {
        if (e instanceof Revoked || e instanceof Rejected || signal?.aborted) throw e
        await sleep(wait, signal)
      }
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}
