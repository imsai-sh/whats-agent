import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CLIENT } from '../rpc.ts'
import { configDir, openIpc, type Ipc } from './ipc.ts'

/**
 * WorkBuddy 手机端遥控电脑用的那条加密通道。它的本机通道不能直接开会话，所以像手机端一样绕一圈：
 * 指令发到 WorkBuddy 的服务器，再转给这台电脑上的桌面版；回复从长连接回来。内容两头加密并签名。
 */
const HOST = 'www.workbuddy.cn'
const PART_BYTES = 16_000
const MAX_PARTS = 1024
const TIMEOUT_MS = 30_000

type Json = Record<string, any>

export interface Keys {
  keyVersion: number | string
  encryptionKeys: Record<string, string>
  signingKeys: Record<string, string>
}

interface Credentials extends Keys {
  cfWsUrl: string
  apisixPublishUrl: string
  connectToken: string
  publishToken: string
  expiresIn?: number
}

export interface Envelope extends Json {
  msgId: string
  partIndex: number
  partTotal: number
}

/** WorkBuddy 收到了，但不肯做。和网络问题不同，重试没有用 */
export class Refused extends Error {}

/** 引擎只需要这些，测试时可以换掉 */
export interface Remote {
  call(method: string, args: unknown[], signal: AbortSignal): Promise<any>
  close(): void
}

interface Link {
  ws: WebSocket
  uid: string
  device: string
  sender: string
  creds: Credentials
  expires: number
}

export class Channel implements Remote {
  private link: Link | undefined
  private nextId = 0
  /** 等着长连接回应的，按编号 */
  private acks = new Map<number, (m: Json) => void>()
  /** 等着桌面版回复的，按频道 */
  private replies = new Map<string, (m: Json) => void>()
  private parts = new Map<string, Buffer[]>()

  async call(method: string, args: unknown[], signal: AbortSignal): Promise<any> {
    const over = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    try {
      const link = await this.connected(signal)
      return await this.request(link, method, args, over)
    } catch (e) {
      signal.throwIfAborted()
      throw over.aborted ? new Error('WorkBuddy 没有回应，请看看它的桌面版是不是还开着') : e
    }
  }

  close() {
    this.link?.ws.close()
    this.link = undefined
  }

  /** 凭据半小时左右过期，过期或断开了就重新连 */
  private async connected(signal: AbortSignal): Promise<Link> {
    if (this.link?.ws.readyState === WebSocket.OPEN && Date.now() < this.link.expires) return this.link
    this.close()
    const { ipc, launched } = await openIpc(signal)
    const found = await authorize(ipc, launched, signal).finally(() => ipc.close())
    const ws = new WebSocket(trusted(found.creds.cfWsUrl, 'wss:'))
    ws.addEventListener('message', (e) => this.receive(ws, String(e.data)))
    await new Promise<void>((resolve, reject) => {
      const fail = () => (ws.close(), reject(new Error('连不上 WorkBuddy 的服务器，请检查网络')))
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', fail, { once: true })
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]).addEventListener('abort', fail, { once: true })
    })
    const link = { ...found, ws, expires: Date.now() + ((found.creds.expiresIn ?? 1800) - 60) * 1000 }
    this.link = link
    await this.send(link, 'connect', { token: found.creds.connectToken, data: { deviceId: found.sender, clientType: 'web' } }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
    return link
  }

  private async request(link: Link, type: string, args: unknown[], signal: AbortSignal): Promise<any> {
    const requestId = randomUUID()
    const replyChannel = `reply:${requestId}#${link.uid}`
    const reply = this.wait(this.replies, replyChannel, link.ws, signal)
    reply.catch(() => {}) // 可能在发送途中就失败了，下面会报错
    try {
      await this.send(link, 'subscribe', { channel: replyChannel }, signal)
      const channel = `executor:${link.device}`
      for (const data of seal({ type, args, requestId, replyChannel }, link.creds, channel, link.sender)) {
        const r = await fetch(trusted(link.creds.apisixPublishUrl, 'https:'), {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { 'Content-Type': 'application/json', 'X-Channel': channel, 'X-Channel-Scope': 'executor', 'X-User-Id': link.uid, Authorization: `Bearer ${link.creds.publishToken}` },
          body: JSON.stringify({ channel, data }),
        })
        const sent = r.ok ? ((await r.json()) as Json) : { error: r.status }
        if (sent.error || sent.code) throw new Error(`WorkBuddy 的服务器没有收下消息（${sent.error?.message ?? sent.error ?? sent.code}）`)
      }
      return unwrap(await reply)
    } finally {
      this.replies.delete(replyChannel)
      if (link.ws.readyState === WebSocket.OPEN) link.ws.send(JSON.stringify({ id: ++this.nextId, unsubscribe: { channel: replyChannel } }))
    }
  }

  private async send(link: Link, method: string, params: Json, signal: AbortSignal) {
    const id = ++this.nextId
    const ack = this.wait(this.acks, id, link.ws, signal)
    link.ws.send(JSON.stringify({ id, [method]: params }))
    const { error } = await ack
    if (error) throw new Error(`WorkBuddy 的服务器拒绝了连接（${error.message ?? error.code}）`)
  }

  private wait<K>(waiting: Map<K, (m: Json) => void>, key: K, ws: WebSocket, signal: AbortSignal): Promise<Json> {
    return new Promise<Json>((resolve, reject) => {
      const lost = () => reject(new Error('和 WorkBuddy 的连接断开了'))
      const stop = () => reject(signal.reason)
      const clean = () => {
        waiting.delete(key)
        ws.removeEventListener('close', lost)
        signal.removeEventListener('abort', stop)
      }
      waiting.set(key, (m) => (clean(), resolve(m)))
      ws.addEventListener('close', lost)
      signal.addEventListener('abort', stop)
      if (signal.aborted) stop()
      else if (ws.readyState !== WebSocket.OPEN) lost()
    })
  }

  /** 一帧里可能有几条，一行一条。空对象是心跳，原样回过去 */
  private receive(ws: WebSocket, frame: string) {
    for (const line of frame.split('\n').filter(Boolean)) {
      const m: Json = JSON.parse(line)
      if (!Object.keys(m).length) ws.send('{}')
      else if (m.id) this.acks.get(m.id)?.(m)
      const { channel, pub } = m.push ?? {}
      const waiting = this.replies.get(channel)
      if (!waiting || !pub?.data || !this.link) continue
      try {
        const whole = this.join(channel, pub.data, open(pub.data, this.link.creds, channel))
        if (whole) waiting(JSON.parse(whole.toString()))
      } catch {
        // 签名不对或解不开的不是 WorkBuddy 发的，当没收到
      }
    }
  }

  /** 长的内容分几片发来，收齐了才返回 */
  private join(channel: string, { msgId, partIndex, partTotal }: Envelope, part: Buffer): Buffer | undefined {
    const key = `${channel}/${msgId}`
    const parts = this.parts.get(key) ?? []
    parts[partIndex] = part
    this.parts.set(key, parts)
    if (parts.filter(Boolean).length < partTotal) return
    this.parts.delete(key)
    return Buffer.concat(parts)
  }
}

/** 借桌面版的登录身份，换一份只能遥控这台电脑的临时凭据 */
async function authorize(ipc: Ipc, launched: boolean, signal: AbortSignal) {
  const { accounts = [] } = await ipc.fetch('GET', '/console/accounts', undefined, signal)
  const uid = (accounts.find((a: Json) => a.type === 'personal') ?? accounts[0])?.uid
  if (!uid) throw new Error('WorkBuddy 还没登录，请先在它的桌面版里登录')
  const mine = (await readFile(join(configDir(), 'device-id'), 'utf8').catch(() => '')).trim()
  // 刚打开的话，要过几秒才上线
  for (const deadline = Date.now() + (launched ? 15_000 : 0); ; ) {
    const { devices = [] } = await ipc.fetch('GET', '/console/as/conversation-sync/devices/online', undefined, signal)
    const device = devices.find((d: Json) => d.deviceId === mine)
    // 2 是主人关掉了，没设置过（0）和 1 都算开着，和桌面版自己的判断一致
    if (device?.remoteViewFlag === 2) throw new Error('请在 WorkBuddy 桌面版的设置里打开「允许移动端访问此设备」，再试一次')
    if (device?.onlineFlag) break
    if (Date.now() >= deadline) throw new Error('WorkBuddy 桌面版还没连上它的服务器，请检查网络，或重启它再试')
    await new Promise((r) => setTimeout(r, 1000))
  }
  const sender = randomUUID()
  const creds = await ipc.fetch(
    'POST',
    '/edge-cloud/credentials',
    { userId: uid, deviceId: sender, clientType: 'web', deviceName: CLIENT.title, useDefaultScopes: true, scopes: [`executor:${mine}`], chSdkVersion: '2.3.1' },
    signal,
  )
  return { uid: uid as string, device: mine, sender, creds: creds as Credentials }
}

/** 令牌和对话内容只发给 WorkBuddy 自己的服务器 */
function trusted(raw: string, protocol: 'wss:' | 'https:'): string {
  const url = new URL(raw)
  if (url.protocol !== protocol || url.hostname !== HOST) throw new Error(`WorkBuddy 给了一个不认识的地址：${url.hostname}`)
  return url.href
}

function unwrap(reply: Json): any {
  const body: Json = reply.payload ?? reply
  const failed = body.success === false ? body.error || body.message || body.code || '没有说明原因' : body.result?.errorCode ? body.result.errorMessage || body.result.errorCode : undefined
  if (failed) throw new Refused(`WorkBuddy 出错了：${typeof failed === 'string' ? failed : JSON.stringify(failed)}`)
  return body.result
}

// ---------- 加密和签名 ----------

const SIGNED = ['v', 'msgId', 'partIndex', 'partTotal', 'eventId', 'seq', 'ts', 'iv', 'ciphertext', 'tag', 'keyVersion', 'senderDeviceId', 'eventType']

const sign = (e: Json, key: Buffer) => createHmac('sha256', key).update(JSON.stringify(Object.fromEntries(SIGNED.filter((k) => e[k] !== undefined).map((k) => [k, e[k]])))).digest()
const extra = (e: Json) => Buffer.from([e.msgId, e.partIndex, e.partTotal, e.keyVersion].join('|'))

/** 每个频道有自己的密钥。reply:<请求>#<用户> 这种临时频道，用 reply:#<用户> 或 reply:* 的 */
function keyFor(table: Record<string, string>, channel: string): Buffer {
  const scope = channel.slice(0, channel.indexOf(':') + 1)
  const hash = channel.indexOf('#')
  const key = table[channel] ?? (hash > 0 ? table[scope + channel.slice(hash)] : undefined) ?? table[`${scope}*`]
  if (!key) throw new Error('WorkBuddy 没有给这个频道的权限')
  return Buffer.from(key, 'base64')
}

export function seal(payload: unknown, keys: Keys, channel: string, senderDeviceId: string): Envelope[] {
  const plain = Buffer.from(JSON.stringify(payload))
  const partTotal = Math.ceil(plain.length / PART_BYTES)
  if (partTotal > MAX_PARTS) throw new Error('发给 WorkBuddy 的内容太长了')
  const msgId = randomUUID()
  const eventId = randomUUID()
  return Array.from({ length: partTotal }, (_, partIndex) => {
    const iv = randomBytes(12)
    const e: Envelope = { v: 1, msgId, partIndex, partTotal, eventId, ts: Date.now(), iv: iv.toString('base64'), keyVersion: keys.keyVersion, senderDeviceId }
    const cipher = createCipheriv('aes-256-gcm', keyFor(keys.encryptionKeys, channel), iv).setAAD(extra(e))
    e.ciphertext = Buffer.concat([cipher.update(plain.subarray(partIndex * PART_BYTES, (partIndex + 1) * PART_BYTES)), cipher.final()]).toString('base64')
    e.tag = cipher.getAuthTag().toString('base64')
    e.sig = sign(e, keyFor(keys.signingKeys, channel)).toString('base64')
    return e
  })
}

/** 先验签名再解密 */
export function open(e: Envelope, keys: Keys, channel: string): Buffer {
  const { partIndex, partTotal } = e
  if (e.v !== 1 || e.keyVersion !== keys.keyVersion || !Number.isInteger(partTotal) || !Number.isInteger(partIndex) || partTotal < 1 || partTotal > MAX_PARTS || partIndex < 0 || partIndex >= partTotal) throw new Error('格式不对')
  const expected = sign(e, keyFor(keys.signingKeys, channel))
  const actual = Buffer.from(e.sig, 'base64')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('签名不对')
  const decipher = createDecipheriv('aes-256-gcm', keyFor(keys.encryptionKeys, channel), Buffer.from(e.iv, 'base64'), { authTagLength: 16 })
  decipher.setAAD(extra(e)).setAuthTag(Buffer.from(e.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(e.ciphertext, 'base64')), decipher.final()])
}
