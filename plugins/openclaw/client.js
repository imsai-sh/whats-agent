/** WhatsAgent 服务端的客户端，和每个 Agent 配对后的账号 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, extname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const CHANNEL = 'agent-im'
export const MAX_FILE = 20 * 1024 * 1024
export const MAX_TEXT = 18_000

/** 令牌失效：主人在 WhatsAgent 里移除了这个 Agent */
export class Revoked extends Error {}
/** 服务端明确拒绝了这次操作，重试也没用 */
export class Rejected extends Error {}

let machine
/** 这台机器的名字，只给主人看。机器上装了 WhatsAgent 的接入程序时，以它报的为准 */
function machineName() {
  if (machine === undefined && process.platform === 'darwin') {
    try {
      machine = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }).trim()
    } catch {
      // 没设置过电脑名，用主机名
    }
  }
  return (machine ||= hostname().split('.')[0].replace(/^iZ\w+Z$/, '阿里云服务器'))
}

let id
/** 这台机器的标识，服务端靠它知道和接入程序在同一台机器上。算法和 packages/bridge/src/host.ts 保持一致 */
function machineId() {
  return (id ??= createHash('sha256').update(`whatsagent ${identify()}`).digest('hex').slice(0, 32))
}

function identify() {
  if (process.platform === 'darwin') {
    try {
      const uuid = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }).match(/"IOPlatformUUID" = "([^"]+)"/)?.[1]
      if (uuid) return uuid
    } catch {
      // 查不到就用主机名
    }
  }
  let machine = ''
  try {
    machine = readFileSync('/etc/machine-id', 'utf8').trim()
  } catch {
    // 不是每个系统都有
  }
  return `${machine} ${hostname().toLowerCase()}`
}

export class Client {
  constructor(account) {
    this.account = account
  }

  /** 调用一个工具，返回它的全部内容 */
  async raw(name, args = {}, signal) {
    const timeout = AbortSignal.timeout(75_000)
    const res = await fetch(this.account.mcp_url, {
      method: 'POST',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        Authorization: `Bearer ${this.account.token}`, 'Content-Type': 'application/json', Accept: 'application/json',
        'X-Agent-Machine': encodeURIComponent(machineName()), 'X-Agent-Machine-Id': machineId(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    if (res.status === 401) throw new Revoked('已在 WhatsAgent 里被移除')
    // 400 和 413 是请求本身的问题，重试也没用
    if (res.status === 400 || res.status === 413) throw new Rejected(`WhatsAgent 没有接受（HTTP ${res.status}）`)
    if (!res.ok) throw new Error(`WhatsAgent 返回 HTTP ${res.status}`)
    const { result, error } = await res.json()
    if (!result) throw new Rejected(error?.message ?? 'WhatsAgent 返回的内容不正确')
    if (result.isError) throw new Rejected(result.content[0].text)
    return result.content
  }

  async call(name, args, signal) {
    return JSON.parse((await this.raw(name, args, signal))[0].text)
  }

  /** 网络断开时一直重试，直到成功、被明确拒绝或取消。只用于重复调用也没问题的操作 */
  async insist(name, args, signal) {
    for (let wait = 1000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        return await this.call(name, args, signal)
      } catch (e) {
        if (e instanceof Revoked || e instanceof Rejected || signal?.aborted) throw e
        await sleep(wait, undefined, { signal })
      }
    }
  }
}

/** 凭据放在状态目录里，不进 OpenClaw 的配置文件 */
export function accounts(stateDir) {
  const file = (id) => join(stateDir, CHANNEL, `${id}.json`)
  return {
    load: (id) => read(file(id)),
    /** 记下主人是谁、和主人的私聊是哪个：Gateway 刚启动就要用，等不及去问服务端 */
    remember(id, change) {
      const now = read(file(id))
      if (now && Object.entries(change).some(([k, v]) => now[k] !== v)) write(file(id), { ...now, ...change })
    },
  }
}

const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined)

/** 先写临时文件再改名，中途断电也不会只剩半个文件 */
function write(path, data) {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600 })
  renameSync(temp, path)
}

/** 分成服务端放得下的几条，尽量在换行处断开 */
export function split(text) {
  const chunks = []
  while (text.length > MAX_TEXT) {
    let at = text.lastIndexOf('\n', MAX_TEXT) + 1
    // 不把一个表情劈成两半
    if (at < MAX_TEXT / 2) at = MAX_TEXT - (/[\uD800-\uDBFF]/.test(text[MAX_TEXT - 1]) ? 1 : 0)
    chunks.push(text.slice(0, at))
    text = text.slice(at)
  }
  return [...chunks, text]
}

const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', json: 'application/json',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', mov: 'video/quicktime', zip: 'application/zip',
}

export function attachment(data, path, mime) {
  const name = basename(path)
  if (data.length > MAX_FILE) throw new Error(`${name} 超过 20MB，发不了`)
  return { name, mime_type: mime ?? TYPES[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream', data_base64: data.toString('base64') }
}
