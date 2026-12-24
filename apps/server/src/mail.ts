import { createTransport } from 'nodemailer'
import type { Config } from './config.ts'

export interface Mail {
  to: string
  subject: string
  text: string
  html?: string
}

export interface Mailer {
  /** log：没有配置 MAIL_URL，邮件只打印出来，不会真的发出去 */
  mode: 'send' | 'log'
  send(mail: Mail): Promise<void>
  /** log 模式下最近的邮件，本地开发和测试从这里取验证码 */
  sent?: Mail[]
}

export function createMailer({ mailUrl, mailFrom }: Config): Mailer {
  if (mailUrl) return { mode: 'send', send: /^https?:/.test(mailUrl) ? relay(mailUrl) : smtp(mailUrl, mailFrom) }
  const sent: Mail[] = []
  return {
    mode: 'log',
    sent,
    send: async (mail) => {
      sent.push(mail)
      if (sent.length > 50) sent.shift()
      console.log(`[邮件未发送，没有配置 MAIL_URL] 收件人 ${mail.to}\n${mail.subject}\n${mail.text}\n`)
    },
  }
}

function smtp(url: string, from: string): Mailer['send'] {
  const transport = createTransport(url)
  return async (mail) => void (await transport.sendMail({ from: { name: 'WhatsAgent', address: from }, ...mail }))
}

/** 交给 deploy/mail-relay 发，发件人由它决定 */
function relay(mailUrl: string): Mailer['send'] {
  const url = new URL(mailUrl)
  const key = decodeURIComponent(url.password)
  url.username = url.password = ''
  return async (mail) => {
    const signal = AbortSignal.timeout(15_000)
    const res = await reach(() => fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(mail),
      signal,
    }))
    if (!res.ok) throw Object.assign(new Error('发信失败'), { code: `${res.status} ${(await res.text()).slice(0, 60)}` })
  }
}

/**
 * 没连上或中途断开就重试：国内服务器到境外的线路时好时坏。
 * 断开时对方可能已经发了，重试会多一封一样的邮件，比收不到验证码好。
 */
export async function reach(request: () => Promise<Response>): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request()
    } catch (e) {
      // fetch 在网络出错时抛 TypeError，原因在 cause 里；总时间用完抛的是 TimeoutError，不再试
      if (!(e instanceof TypeError)) throw e
      if (attempt === 3) throw Object.assign(new Error('连不上对方服务器'), { code: (e.cause as { code?: string } | undefined)?.code ?? e.name })
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
}
