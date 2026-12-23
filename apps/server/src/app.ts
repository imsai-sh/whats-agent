import type { Config } from './config.ts'
import type { Db } from './db.ts'
import type { Live } from './live.ts'
import type { Mailer } from './mail.ts'
import type { Apns } from './push.ts'
import type { Review } from './review.ts'

/** 整个服务共用的东西。业务函数都以它为第一个参数，测试可以各建一套。 */
export interface App {
  config: Config
  db: Db
  live: Live
  mail: Mailer
  /** 没配苹果推送的密钥就没有 */
  apns?: Apns
  /** 没配审核用的演示账号就没有 */
  review?: Review
}

/** 会原样返回给调用方的错误。Agent 通过 MCP 调用时看到的是 message。 */
export class HttpError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message?: string) {
    super(message ?? code)
    this.status = status
    this.code = code
  }
}

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const now = () => Date.now()
