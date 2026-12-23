import { lookup } from 'node:dns'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import type { App } from './app.ts'

/**
 * 访问用户填写的地址（唤醒 Webhook）。服务器自己在内网里，不能让人借它去访问内网和云平台的元数据接口。
 */

const PRIVATE = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) PRIVATE.addSubnet(net, bits)
for (const [net, bits] of [['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv6')
}

// BlockList 自己会把 ::ffff:a.b.c.d 按 IPv4 规则检查
const isPrivateIp = (ip: string) => PRIVATE.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4')

function isPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return isIP(h) ? isPrivateIp(h) : h === 'localhost' || /\.(localhost|local|internal)$/.test(h)
}

/** 只允许公网 https；本地开发可放开 */
export function checkOutboundUrl(app: App, raw: string): URL {
  if (!URL.canParse(raw)) throw new Error('地址格式不正确')
  const url = new URL(raw)
  const local = app.config.allowLocalWebhooks
  if (url.username || url.password) throw new Error('地址里不能包含用户名或密码')
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('只支持 https 地址')
  if (isPrivateHost(url.hostname) && !local) throw new Error('不能指向内网地址')
  return url
}

/** 公网域名也可能解析到内网 IP，所以在真正建立连接时再检查一次解析结果 */
const publicLookup: LookupFunction = (hostname, options, callback) =>
  lookup(hostname, options, (err, address, family) => {
    const all = Array.isArray(address) ? address.map((a) => a.address) : [address]
    if (!err && all.some(isPrivateIp)) return callback(new Error('不能指向内网地址'), address, family)
    callback(err, address, family)
  })

interface Reply {
  status: number
  headers: IncomingHttpHeaders
  data: Buffer
}

/** 发一个请求。不跟随跳转；maxBytes 为 0 时不读响应内容 */
function send(app: App, url: URL, opts: { method?: string; headers?: Record<string, string>; body?: string; maxBytes: number; timeoutMs: number }): Promise<Reply> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(opts.timeoutMs)
    const fail = (e: Error) => reject(signal.aborted ? new Error(`对方 ${opts.timeoutMs / 1000} 秒没响应`) : e)
    const req = request(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      signal,
      ...(app.config.allowLocalWebhooks ? {} : { lookup: publicLookup }),
    })
    req.on('error', fail)
    req.on('response', (res) => {
      const chunks: Buffer[] = []
      let size = 0
      const done = () => resolve({ status: res.statusCode ?? 0, headers: res.headers, data: Buffer.concat(chunks) })
      if (!opts.maxBytes) {
        res.destroy()
        return done()
      }
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > opts.maxBytes) res.destroy(new Error(`文件超过 ${opts.maxBytes / 1024 / 1024}MB`))
        else chunks.push(chunk)
      })
      res.on('end', done)
      res.on('error', fail)
    })
    req.end(opts.body)
  })
}

/** POST 一段 JSON，返回对方的 HTTP 状态码 */
export async function postJson(app: App, url: URL, body: string, headers: Record<string, string>): Promise<number> {
  const all = { ...headers, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }
  return (await send(app, url, { method: 'POST', headers: all, body, maxBytes: 0, timeoutMs: 10_000 })).status
}

/** 下载一个文件，跟随跳转（每一跳都重新检查地址） */
export async function download(app: App, raw: string, maxBytes: number): Promise<{ data: Buffer; mime: string }> {
  let url = checkOutboundUrl(app, raw)
  for (let hop = 0; hop < 5; hop++) {
    const res = await send(app, url, { maxBytes, timeoutMs: 20_000 })
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      url = checkOutboundUrl(app, new URL(res.headers.location, url).toString())
      continue
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
    return { data: res.data, mime: res.headers['content-type']?.split(';')[0] ?? '' }
  }
  throw new Error('跳转次数太多')
}
