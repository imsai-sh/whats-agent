import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export const sha256 = (data: string) => createHash('sha256').update(data).digest('base64url')

export const hmacSign = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('base64url')

/** 常量时间比较 */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
