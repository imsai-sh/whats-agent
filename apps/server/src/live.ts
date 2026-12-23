import type { ClientEvent } from '@agent-im/protocol'
import type { WebSocket } from 'ws'

/**
 * 只在内存里的实时部分：人类客户端的 WebSocket，和正在长轮询的请求。
 * 数据库才是准的，这里丢了任何东西，客户端重连、Agent 重新轮询都能补回来。
 * 现在是单进程；要跑多个进程时，把 push 和 fire 改成经 PostgreSQL 的 LISTEN/NOTIFY 广播即可。
 */
export class Live {
  private sockets = new Map<string, Map<WebSocket, string>>()
  private waiters = new Map<string, Set<() => void>>()
  private closing = false

  addSocket(userId: string, sessionHash: string, ws: WebSocket) {
    const mine = this.sockets.get(userId) ?? new Map<WebSocket, string>()
    this.sockets.set(userId, mine.set(ws, sessionHash))
    ws.on('close', () => {
      mine.delete(ws)
      if (!mine.size && this.sockets.get(userId) === mine) this.sockets.delete(userId)
    })
    ws.on('error', () => ws.terminate())
    ws.on('message', (data) => {
      if (String(data) === 'ping') ws.send('pong')
    })
    ws.send(JSON.stringify({ type: 'hello' } satisfies ClientEvent))
  }

  push(userIds: string[], event: ClientEvent) {
    const data = JSON.stringify(event)
    for (const id of userIds) for (const ws of this.sockets.get(id)?.keys() ?? []) ws.send(data)
  }

  /** 退出登录：断开这个登录会话的所有连接 */
  closeSession(userId: string, sessionHash: string) {
    for (const [ws, hash] of this.sockets.get(userId) ?? []) if (hash === sessionHash) ws.close(4001, 'session ended')
  }

  waiting(key: string) {
    return this.waiters.has(key)
  }

  fire(key: string) {
    for (const wake of this.waiters.get(key) ?? []) wake()
  }

  /** 先登记再查数据库：登记之后发生的事一定会把 wait 叫醒，不会漏。用完要 close。 */
  listen(key: string) {
    let fired = this.closing
    let resume: (() => void) | undefined
    const wake = () => {
      fired = true
      resume?.()
    }
    const set = this.waiters.get(key) ?? new Set()
    this.waiters.set(key, set.add(wake))
    return {
      /** 等到被叫醒、超时或请求断开 */
      wait: async (ms: number, signal?: AbortSignal) => {
        if (!fired && ms > 0 && !signal?.aborted) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ms)
            signal?.addEventListener('abort', () => resolve(), { once: true })
            resume = () => {
              clearTimeout(timer)
              resolve()
            }
          })
        }
        fired = this.closing
      },
      close: () => {
        set.delete(wake)
        if (!set.size && this.waiters.get(key) === set) this.waiters.delete(key)
      },
    }
  }

  get stopped() {
    return this.closing
  }

  /** 停机：让长轮询立即返回，断开所有客户端（它们会自动重连） */
  shutdown() {
    this.closing = true
    for (const set of this.waiters.values()) for (const wake of set) wake()
    for (const mine of this.sockets.values()) for (const ws of mine.keys()) ws.close(1012, 'restarting')
  }
}
