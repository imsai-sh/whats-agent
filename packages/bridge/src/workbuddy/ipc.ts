import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { CLIENT } from '../rpc.ts'

/**
 * WorkBuddy 桌面版运行时，在本机开着一个给其他工具用的通道（wbipc）：地址和票据写在 endpoint.json 里，只有本人能读。
 * 我们只用它做一件事：借桌面版已登录的身份请求 WorkBuddy 的接口，不接触登录令牌本身。
 */
const VERSION = 1
const MAX_FRAME = 1024 * 1024

export const configDir = () => process.env.WORKBUDDY_CONFIG_DIR?.trim() || join(homedir(), '.workbuddy')

/** 桌面版装在哪。没装时返回默认位置 */
export function appPath(): string {
  const all =
    process.platform === 'darwin'
      ? ['/Applications/WorkBuddy.app', join(homedir(), 'Applications/WorkBuddy.app')]
      : process.platform === 'win32'
        ? [join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData/Local'), 'Programs/WorkBuddy/WorkBuddy.exe'), join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WorkBuddy/WorkBuddy.exe')]
        : ['/opt/WorkBuddy/workbuddy', '/usr/bin/workbuddy']
  return all.find((p) => existsSync(p)) ?? all[0]!
}

class NotRunning extends Error {}

/** 连上本机的 WorkBuddy。没开就在后台打开，等它准备好 */
export async function openIpc(signal: AbortSignal): Promise<{ ipc: Ipc; launched: boolean }> {
  try {
    return { ipc: await Ipc.connect(signal), launched: false }
  } catch (e) {
    if (!(e instanceof NotRunning)) throw e
  }
  launch()
  for (const deadline = Date.now() + 30_000; ; ) {
    await new Promise((r) => setTimeout(r, 500))
    signal.throwIfAborted()
    try {
      return { ipc: await Ipc.connect(signal), launched: true }
    } catch (e) {
      if (Date.now() > deadline) throw e
    }
  }
}

function launch() {
  const app = appPath()
  const [command, args] = process.platform === 'darwin' ? ['/usr/bin/open', ['-g', '-j', '-a', app]] : [app, []]
  const child = spawn(command, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => {}) // 打不开的话，等不到通道时会报错
  child.unref()
}

type Json = Record<string, any>

export class Ipc {
  private socket: Socket
  private lines: AsyncIterator<string>
  private nextId = 0
  private channel = ''

  static async connect(signal: AbortSignal): Promise<Ipc> {
    const found: Json = await readFile(join(configDir(), 'wbipc/endpoint.json'), 'utf8').then(JSON.parse).catch(() => ({}))
    if (!found.endpoint || !found.ticket) throw new NotRunning('WorkBuddy 没有打开，请先打开它并登录')
    // Windows 上写的是 unix:\\.\pipe\…
    const socket = createConnection(process.platform === 'win32' ? found.endpoint.replace(/^unix:/, '') : found.endpoint)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', () => reject(new NotRunning('WorkBuddy 没有打开，请先打开它并登录')))
    })
    const ipc = new Ipc(socket)
    try {
      await ipc.handshake(found.endpoint, found.ticket, signal)
      return ipc
    } catch (e) {
      ipc.close()
      throw e
    }
  }

  private constructor(socket: Socket) {
    this.socket = socket
    socket.on('error', () => {}) // 断开后 read 会报错
    this.lines = createInterface({ input: socket })[Symbol.asyncIterator]()
  }

  /** 双方各自证明手里有票据，票据本身不在通道里传 */
  private async handshake(endpoint: string, ticket: string, signal: AbortSignal) {
    const mine = randomBytes(16).toString('base64url')
    this.write({
      type: 'session_hello',
      protocol_min: VERSION,
      protocol_max: VERSION,
      client_nonce: mine,
      ticket_id: createHash('sha256').update(ticket).digest('hex').slice(0, 16),
      client: { kind: 'tool', id: CLIENT.name, version: CLIENT.version },
    })
    const challenge = await this.read(signal)
    const theirs = String(challenge.server_nonce ?? '')
    const expected = Buffer.from(proof(ticket, 'wbipc-s', endpoint, mine, theirs))
    const actual = Buffer.from(String(challenge.server_proof ?? ''))
    if (challenge.type !== 'session_challenge' || !theirs || expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('没能和 WorkBuddy 建立连接，请重启 WorkBuddy 再试')
    this.write({ type: 'session_prove', client_proof: proof(ticket, 'wbipc-c', endpoint, mine, theirs) })
    if ((await this.read(signal)).type !== 'session_hello_ack') throw new Error('WorkBuddy 拒绝了连接，请重启 WorkBuddy 再试')
    this.channel = (await this.request('broker/GetPipe', { pipe: 'wb.request' }, signal)).channel
  }

  /** 以桌面版登录的身份请求 WorkBuddy 的接口 */
  async fetch(method: 'GET' | 'POST', path: string, body: Json | undefined, signal: AbortSignal): Promise<Json> {
    const r = await this.request(`${this.channel}/http.fetch`, { method, path, ...(body ? { body_b64: Buffer.from(JSON.stringify(body)).toString('base64') } : {}) }, signal, 'call')
    if (r.status === 401 || r.status === 403) throw new Error('WorkBuddy 还没登录，请先在它的桌面版里登录')
    const reply: Json = r.body_b64 ? JSON.parse(Buffer.from(r.body_b64, 'base64').toString()) : {}
    if (r.status < 200 || r.status >= 300 || (reply.code && reply.code !== '0')) throw new Error(`WorkBuddy 出错了：${reply.message || reply.msg || `HTTP ${r.status}`}`)
    return reply.data ?? reply
  }

  close() {
    this.socket.destroy()
  }

  /** 一次只有一个请求在进行，所以按顺序读就行 */
  private async request(method: string, params: Json, signal: AbortSignal, mode?: string): Promise<Json> {
    const id = ++this.nextId
    this.write({ jsonrpc: '2.0', id, method, params, ...(mode ? { mode } : {}) })
    for (;;) {
      const m = await this.read(signal)
      if (m.id !== id) continue
      if (m.error) throw new Error(`WorkBuddy 出错了：${m.error.message ?? m.error.code}`)
      return m.result ?? {}
    }
  }

  private async read(signal: AbortSignal): Promise<Json> {
    const over = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const stop = () => this.close()
    over.addEventListener('abort', stop, { once: true })
    try {
      const { value, done } = await this.lines.next()
      if (done) {
        signal.throwIfAborted()
        throw new Error('和 WorkBuddy 的连接断开了，请重试')
      }
      return JSON.parse(value)
    } finally {
      over.removeEventListener('abort', stop)
    }
  }

  private write(m: Json) {
    const line = JSON.stringify(m) + '\n'
    if (line.length > MAX_FRAME) throw new Error('发给 WorkBuddy 的内容太长了')
    this.socket.write(line)
  }
}

export function proof(ticket: string, role: 'wbipc-s' | 'wbipc-c', endpoint: string, clientNonce: string, serverNonce: string): string {
  const mac = createHmac('sha256', ticket)
  for (const part of [role, String(VERSION), endpoint, clientNonce, serverNonce]) {
    const raw = Buffer.from(part)
    const length = Buffer.alloc(4)
    length.writeUInt32BE(raw.length)
    mac.update(length).update(raw)
  }
  return mac.digest('base64url')
}
