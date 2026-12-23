import { createPublicKey, verify, type JsonWebKey } from 'node:crypto'
import { HttpError, MINUTE, now } from './app.ts'

/** 苹果和 Google 登录都会给一个 RS256 签名的身份令牌（OpenID Connect），校验方法一样 */

export interface Issuer {
  id: 'apple' | 'google'
  name: string
  issuer: string
  /** 只认发给我们自己应用的令牌 */
  audience: string
  keysUrl: string
}

type Key = JsonWebKey & { kid?: string }
const cache = new Map<string, { keys: Key[]; fetchedAt: number }>()

/** 对方会轮换公钥：遇到没见过的编号才重新拉，一分钟最多一次 */
async function publicKey({ id, name, keysUrl }: Issuer, kid: string) {
  const find = () => cache.get(keysUrl)?.keys.find((k) => k.kid === kid)
  if (!find() && now() - (cache.get(keysUrl)?.fetchedAt ?? 0) > MINUTE) {
    try {
      const r = await fetch(keysUrl, { signal: AbortSignal.timeout(8000) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      cache.set(keysUrl, { keys: ((await r.json()) as { keys: Key[] }).keys, fetchedAt: now() })
    } catch (e) {
      console.error(`拉取${name}公钥失败`, (e as Error).message)
      throw new HttpError(503, `${id}_unavailable`, `暂时连不上${name}的登录服务，请稍后再试，或换一种方式登录`)
    }
  }
  return find()
}

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())

/** 签名、签发方、接收方和有效期都对才返回内容。nonce 由调用方核对 */
export async function verifyIdToken(from: Issuer, token: unknown): Promise<(Record<string, unknown> & { sub: string }) | undefined> {
  if (typeof token !== 'string' || token.length > 8192) return
  const [head, payload, signature, extra] = token.split('.')
  if (!head || !payload || !signature || extra !== undefined) return
  let header: { alg?: unknown; kid?: unknown }
  let claims: Record<string, unknown>
  try {
    header = decode(head)
    claims = decode(payload)
  } catch {
    return
  }
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string' || !claims) return
  const key = await publicKey(from, header.kid)
  if (!key || !verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'))) return
  const { iss, aud, exp, sub } = claims
  if (iss !== from.issuer || aud !== from.audience || typeof exp !== 'number' || exp * 1000 <= now() || typeof sub !== 'string' || !sub) return
  return { ...claims, sub }
}
