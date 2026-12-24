import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { isBridge, type MachineJob, type MachineResult } from '@agent-im/protocol'
import { machineId, machineName } from './host.ts'
import { Rejected, Revoked, sleep, type Fetch } from './im.ts'
import type { Bridge } from './index.ts'

/** 没有桌面的机器（云服务器）：把现状报给 WhatsAgent，照主人在客户端里拨的开关接入、启用、停用 */

/** 这台机器在哪个站点上登记过 */
export interface Joined {
  server: string
  token: string
}

export function readJoined(file: string): Joined | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

/** 用安装命令里的一次性码登记，返回这台机器的名字 */
export async function enroll(fetch: Fetch, file: string, server: string, code: string): Promise<string> {
  const { token, name } = await call<{ token: string; name: string }>(fetch, { server, token: '' }, 'join', { code, name: await machineName(), device: await machineId() })
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ server, token }), { mode: 0o600 })
  chmodSync(file, 0o600)
  return name
}

/** 主人已经在客户端里移除过的，也算成功 */
export const leave = (fetch: Fetch, joined: Joined) => call(fetch, joined, 'leave', {}).catch((e) => {
  if (!(e instanceof Revoked)) throw e
})

async function call<T>(fetch: Fetch, { server, token }: Joined, path: string, body: object, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(60_000)
  const r = await fetch(`${server}/api/machine/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (r.status === 401) throw new Revoked('这台服务器已经从 WhatsAgent 里移除')
  const data = (await r.json().catch(() => ({}))) as { message?: string }
  if (!r.ok) throw r.status < 500 ? new Rejected(data.message ?? `HTTP ${r.status}`) : new Error(`服务器返回 HTTP ${r.status}`)
  return data as T
}

export interface MachineOptions {
  joined: Joined
  bridge: Bridge
  fetch?: Fetch
  /** OpenClaw、Hermes 插件放在哪，接入前从站点下载 */
  plugins: string
  /** 正在运行的程序文件，有新版时换掉它。从源码运行时没有 */
  program?: string
  log?: (message: string) => void
}

/** 一直同步到被移除（removed）、该重启换新版（updated），或 signal 叫停 */
export class Machine {
  private opts: MachineOptions
  private fetch: Fetch
  private poll?: AbortController
  /** 上次报的 Bot 现状 */
  private sent = ''
  private version: string | undefined
  /** 试过没换成的版本，不反复下载 */
  private skipped: string | undefined

  constructor(opts: MachineOptions) {
    this.opts = opts
    this.fetch = opts.fetch ?? globalThis.fetch
    this.version = opts.program && sha256(readFileSync(opts.program))
  }

  /** Bot 上线、开工、出错时调用：不等这一轮结束，马上报上去 */
  changed() {
    if (JSON.stringify(this.bots()) !== this.sent) this.poll?.abort()
  }

  private bots() {
    return this.opts.bridge.list().map(({ dir: _, ...b }) => b)
  }

  async run(signal: AbortSignal): Promise<'removed' | 'updated' | 'stopped'> {
    const { bridge, joined, log = () => {} } = this.opts
    let done: (MachineResult & { id: string }) | undefined
    let wait = 1000
    while (!signal.aborted) {
      const poll = (this.poll = new AbortController())
      try {
        const found = await bridge.scan(joined.server)
        const bots = this.bots()
        this.sent = JSON.stringify(bots)
        const { job, version } = await call<{ job?: MachineJob; version?: string }>(this.fetch, joined, 'sync', { found, bots, done, name: await machineName(), device: await machineId() }, AbortSignal.any([signal, poll.signal]))
        done = undefined
        wait = 1000
        if (job) done = { id: job.id, ...(await this.perform(job)) }
        else if (version && (await this.update(version))) return 'updated'
      } catch (e) {
        if (signal.aborted) break
        if (e instanceof Revoked) return 'removed'
        // 现状变了，自己打断的。攒一小会儿再报，免得一连串变化报很多次
        if (poll.signal.aborted) await sleep(200, signal)
        else {
          log(`连不上 WhatsAgent，${wait / 1000} 秒后重试：${(e as Error).message}`)
          await sleep(wait, signal)
          wait = Math.min(wait * 2, 30_000)
        }
      }
    }
    return 'stopped'
  }

  private async perform(job: MachineJob): Promise<MachineResult> {
    const { bridge, joined, log = () => {} } = this.opts
    try {
      if (job.do === 'enable') {
        await bridge.setEnabled(job.agentId, job.enabled)
        return {}
      }
      // 再扫一遍核对：只接这台机器上真有的
      const agent = (await bridge.scan(joined.server)).find((a) => a.vendor === job.vendor && a.id === job.agent)
      if (!agent) throw new Error('这台服务器上找不到它了')
      if (!isBridge(agent.vendor)) await this.downloadPlugin(agent.vendor)
      return await bridge.connect({ server: joined.server, code: job.code, vendor: agent.vendor, id: agent.id })
    } catch (e) {
      log(`没有成功：${(e as Error).message}`)
      return { error: (e as Error).message }
    }
  }

  private async downloadPlugin(vendor: string) {
    const r = await this.fetch(`${this.opts.joined.server}/plugins/${vendor}.json`, { signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new Error(`插件下载失败（HTTP ${r.status}）`)
    const dir = join(this.opts.plugins, vendor)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    for (const [name, text] of Object.entries(((await r.json()) as { files: Record<string, string> }).files)) {
      if (basename(name) !== name) throw new Error('插件包里的文件名不正确')
      writeFileSync(join(dir, name), text)
    }
  }

  /** 换成站点上的新版。有 Bot 在干活就等下一轮。返回 true 时要重启 */
  private async update(latest: string): Promise<boolean> {
    const { program, bridge, joined, log = () => {} } = this.opts
    if (!program || latest === this.version || latest === this.skipped || bridge.list().some((b) => b.working)) return false
    const next = `${program}.new.mjs`
    try {
      const r = await this.fetch(`${joined.server}/install/whatsagent.mjs`, { signal: AbortSignal.timeout(120_000) })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const data = Buffer.from(await r.arrayBuffer())
      if (sha256(data) !== latest) throw new Error('下载的内容不完整')
      writeFileSync(next, data)
      // 跑不起来的不换上去
      await promisify(execFile)(process.execPath, [next, 'help'], { timeout: 20_000 })
      renameSync(next, program)
      log('已更新到新版本，正在重启')
      return true
    } catch (e) {
      this.skipped = latest
      rmSync(next, { force: true })
      log(`没能更新：${(e as Error).message}`)
      return false
    }
  }
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
