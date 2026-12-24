import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { childEnv, locate, spawnArgs } from './exec.ts'

/** 本机的一个命令行 Agent，启动后通过标准输入输出说 JSON-RPC，一行一条 */
export interface Program {
  command: string
  product: string
  args: string[]
  env?: Record<string, string>
}

export interface Peer {
  /** 它反过来问我们的事 */
  request?(method: string, params: any): Promise<object>
  notify?(method: string, params: any): void
}

interface Message {
  id?: number | string
  method?: string
  params?: any
  result?: any
  error?: { code?: number; message: string }
}

export const CLIENT = { name: 'agent-im', title: 'WhatsAgent', version: '0.3.0' }

export class RpcError extends Error {
  code?: number
  constructor(e: { code?: number; message: string }) {
    super(e.message)
    this.code = e.code
  }
}

export class Rpc {
  private child: ChildProcess
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private nextId = 0
  private exited: Promise<never>

  static async open(p: Program, cwd: string, peer: Peer = {}): Promise<Rpc> {
    const path = await locate(p.command, p.product)
    const env = { ...(await childEnv()), ...p.env }
    return new Rpc(spawn(...spawnArgs(path, p.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })), p.product, peer)
  }

  private constructor(child: ChildProcess, product: string, peer: Peer) {
    this.child = child
    let errors = ''
    child.stderr!.on('data', (d) => (errors = (errors + d).slice(-2000)))
    child.stdin!.on('error', () => {}) // 进程已退出，由 exited 处理
    this.exited = new Promise((_, reject) => {
      child.once('error', reject)
      child.once('exit', () => reject(new Error(errors.trim().split('\n').at(-1) || `${product} 意外退出了`)))
    })
    this.exited.catch(() => {})
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let m: Message
      try {
        m = JSON.parse(line)
      } catch {
        return // 有的程序会在标准输出里夹日志
      }
      if (m.method && m.id !== undefined) this.answer(m.id, peer.request?.(m.method, m.params) ?? Promise.reject(new Error(`WhatsAgent 不支持 ${m.method}`)))
      else if (m.method) peer.notify?.(m.method, m.params)
      else {
        const waiter = this.pending.get(m.id as number)
        this.pending.delete(m.id as number)
        if (m.error) waiter?.reject(new RpcError(m.error))
        else waiter?.resolve(m.result)
      }
    })
  }

  request(method: string, params: object): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      this.pending.set(id, { resolve, reject })
      this.send({ id, method, params })
    })
  }

  notify(method: string, params?: object) {
    this.send({ method, params })
  }

  kill() {
    this.child.kill()
  }

  /** 干完就关掉进程。主人点停止时先让它自己收尾，3 秒后强制关掉 */
  async run<T>(signal: AbortSignal, work: () => Promise<T>, cancel = () => this.kill()): Promise<T> {
    const stop = () => {
      cancel()
      setTimeout(() => this.kill(), 3000).unref()
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      const result = await Promise.race([work(), this.exited])
      signal.throwIfAborted()
      return result
    } catch (e) {
      signal.throwIfAborted()
      throw e
    } finally {
      signal.removeEventListener('abort', stop)
      this.kill()
    }
  }

  private answer(id: number | string, result: Promise<object>) {
    result.then(
      (result) => this.send({ id, result }),
      (e: Error) => this.send({ id, error: { code: -32603, message: e.message } }),
    )
  }

  private send(m: Message) {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
  }
}
