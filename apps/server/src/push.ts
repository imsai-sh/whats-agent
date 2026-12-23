import { createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { connect, type ClientHttp2Session } from 'node:http2'
import type { StoredMessage } from '@agent-im/protocol'
import { HttpError, MINUTE, now, type App } from './app.ts'
import type { ConversationRow, MemberRow } from './db.ts'

/**
 * 推送到 iPhone。App 不开着也能收到新消息和等主人决定的事。
 * 尽力而为：推送丢了没关系，打开 App 会把消息补齐。
 */

export interface ApnsConfig {
  /** .p8 文件的内容 */
  key: string
  keyId: string
  teamId: string
  /** 只有测试会换掉 */
  url?: string
}

/** 先等一下：人正在电脑上看着这个会话的话，会马上标成已读，手机就不用响了 */
const GRACE = 1000
const TIMEOUT = 10_000
/** 苹果要求同一个令牌用 20 到 60 分钟 */
const TOKEN_TTL = 40 * MINUTE
const MAX_BODY = 300

export class Apns {
  private config: ApnsConfig
  private topic: string
  private key: KeyObject
  private token = { value: '', at: 0 }
  private sessions = new Map<string, ClientHttp2Session>()

  constructor(config: ApnsConfig, topic: string) {
    this.config = config
    this.topic = topic
    // 环境变量里不好写换行：有没有首尾两行、换不换行都认
    const der = Buffer.from(config.key.replace(/-----[^-]+-----|\\n|\s/g, ''), 'base64')
    this.key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  }

  private authorization() {
    if (now() - this.token.at > TOKEN_TTL) {
      const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
      const at = now()
      const unsigned = `${part({ alg: 'ES256', kid: this.config.keyId })}.${part({ iss: this.config.teamId, iat: Math.floor(at / 1000) })}`
      const signature = sign('sha256', Buffer.from(unsigned), { key: this.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
      this.token = { value: `bearer ${unsigned}.${signature}`, at }
    }
    return this.token.value
  }

  /** 和苹果保持一条连接，断了下次再连 */
  private session(sandbox: boolean) {
    const url = this.config.url ?? `https://api${sandbox ? '.sandbox' : ''}.push.apple.com`
    const open = this.sessions.get(url)
    if (open && !open.closed && !open.destroyed) return open
    const session = connect(url)
    session.on('error', () => session.destroy())
    session.on('goaway', () => session.close())
    session.unref()
    this.sessions.set(url, session)
    return session
  }

  /** 返回苹果拒绝的原因，成功就返回 undefined */
  async send(device: { token: string; sandbox: boolean }, payload: object): Promise<string | undefined> {
    const { status, body } = await this.post(device, payload).catch(() => this.post(device, payload))
    if (status === 200) return
    let reason = `HTTP ${status}`
    try {
      reason = JSON.parse(body).reason ?? reason
    } catch {}
    if (reason === 'ExpiredProviderToken') this.token.at = 0
    return reason
  }

  private post(device: { token: string; sandbox: boolean }, payload: object): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const session = this.session(device.sandbox)
      const req = session.request({
        ':method': 'POST',
        ':path': `/3/device/${device.token}`,
        authorization: this.authorization(),
        'apns-topic': this.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        // 手机关机时最多替我们留一天
        'apns-expiration': String(Math.floor(now() / 1000) + 86_400),
      })
      let status = 0
      let body = ''
      req.setEncoding('utf8')
      req.on('response', (h) => (status = Number(h[':status'])))
      req.on('data', (d: string) => (body += d))
      req.on('end', () => (status ? resolve({ status, body }) : reject(new Error('苹果没有回应'))))
      req.on('error', reject)
      // 连接可能已经断了而我们不知道：整条丢掉，重试时重新连
      req.setTimeout(TIMEOUT, () => {
        session.destroy()
        reject(new Error('连接苹果推送服务超时'))
      })
      req.end(JSON.stringify(payload))
    })
  }

  close() {
    for (const s of this.sessions.values()) s.destroy()
  }
}

/** 登记这次登录所在的手机。同一台手机换了账号，就只推给新账号 */
export async function registerDevice(app: App, userId: string, sessionHash: string, input: { token?: unknown; sandbox?: unknown }) {
  const { token } = input
  if (typeof token !== 'string' || !/^[0-9a-f]{64,200}$/.test(token)) throw new HttpError(400, 'invalid_device', '设备标识不正确')
  await app.db.tx(async (tx) => {
    await tx.run('DELETE FROM devices WHERE token = $1 OR session_hash = $2', [token, sessionHash])
    await tx.run('INSERT INTO devices (token, user_id, session_hash, sandbox) VALUES ($1, $2, $3, $4)', [token, userId, sessionHash, input.sandbox === true])
  })
}

/** 这条消息要让谁的手机响 */
function recipients(conv: ConversationRow, members: MemberRow[], m: StoredMessage): string[] {
  if (m.system) return []
  const humans = members.filter((x) => x.kind === 'human' && x.id !== m.senderId).map((x) => x.id)
  const { card } = m
  // 任务进度不打扰；要拿主意的只有主人能选
  if (card) return card.type === 'decision' ? humans.filter((id) => id === card.ownerId) : []
  // 会议里 Agent 会来回聊很多句，点到名才响
  return conv.kind === 'meeting' ? humans.filter((id) => m.mentions.includes(id)) : humans
}

function preview(m: StoredMessage): string {
  if (m.card) return m.card.type === 'decision' ? `等你决定：${m.card.title}` : m.card.title
  const text = (m.body?.text ?? '').replace(/```[\w+#.-]*/g, '').replaceAll('**', '').replace(/\s+/g, ' ').trim()
  if (text) return text.length > MAX_BODY ? `${text.slice(0, MAX_BODY)}…` : text
  const file = m.body?.attachments?.[0]
  return !file ? '' : file.mime.startsWith('image/') ? '[图片]' : `[文件] ${file.name}`
}

/** 发出去就不管了，不拖慢发消息的人 */
export function pushMessage(app: App, conv: ConversationRow, members: MemberRow[], m: StoredMessage) {
  const { apns } = app
  const to = apns ? recipients(conv, members, m) : []
  if (!apns || !to.length) return
  const from = members.find((x) => x.id === m.senderId)
  const sender = from?.name ?? ''
  const alert = { title: conv.kind === 'direct' ? sender : `${sender} · ${conv.title}`, body: preview(m) }

  const run = async () => {
    const devices = await app.db.query<{ token: string; sandbox: boolean; badge: number }>(
      `SELECT d.token, d.sandbox, (
          SELECT count(*)::int FROM members x JOIN messages n ON n.conversation_id = x.conversation_id AND n.seq > x.read_seq
           WHERE x.member_id = d.user_id AND n.sender_id <> d.user_id AND n.system IS NULL
        ) AS badge
         FROM devices d JOIN members r ON r.member_id = d.user_id AND r.conversation_id = $1 AND r.read_seq < $2
        WHERE d.user_id = ANY($3) AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.user_id = d.user_id AND b.blocked_id = ANY($4))`,
      [conv.id, m.seq, to, [m.senderId, from?.ownerId ?? m.senderId]],
    )
    await Promise.all(
      devices.map(async (d) => {
        const reason = await apns.send(d, { aps: { alert, badge: d.badge, sound: 'default', 'thread-id': conv.id }, conversation: conv.id })
        if (!reason) return
        // App 已经删了，或者标识作废了
        if (/^(Unregistered|ExpiredToken|BadDeviceToken|DeviceTokenNotForTopic)$/.test(reason)) await app.db.run('DELETE FROM devices WHERE token = $1', [d.token])
        else console.error('推送失败', reason)
      }),
    )
  }
  setTimeout(() => void run().catch((e) => console.error('推送失败', (e as Error).message)), GRACE).unref()
}
