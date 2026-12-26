import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isBridge, VENDORS, type BridgeVendor, type GatewayVendor, type LocalAgent, type LocalBot } from '@agent-im/protocol'
import { antigravity, dsh } from './acp.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import type { Engine } from './engine.ts'
import { find } from './exec.ts'
import { attachGateway, outdatedGateways, scanGateways, updateGateway } from './gateways.ts'
import { Im, pair, place, Revoked, type Fetch } from './im.ts'
import { scanOrca } from './orca.ts'
import { Projects } from './projects.ts'
import { run } from './runner.ts'
import { plain, type Bot, type Store, type Vault } from './store.ts'
import { DesktopWaker, type Browser } from './waker.ts'
import { workbuddy } from './workbuddy/index.ts'

export { Store, type Bot, type Vault } from './store.ts'
export type { Fetch } from './im.ts'
export type { Sent } from './engine.ts'
export type { Page } from './page.ts'
export type { Browser } from './waker.ts'

const ENGINES: Record<BridgeVendor, Engine> = { claude, codex, antigravity, dsh, workbuddy: workbuddy() }

/** 扫描这台电脑上的 Agent，管理接进来的 Bot。桌面端和命令行共用 */
export class Bridge {
  private store: Store
  private fetch: Fetch
  private engines: Record<BridgeVendor, Engine>
  /** 每个 Bot 在里面有一个自己的文件夹 */
  private home: string
  private plugins: string
  private projects: Projects
  private log: (message: string) => void
  private onChange: () => void
  /** 替没有唤醒入口的 Bot 去叫一声 */
  readonly waker: DesktopWaker
  private running = new Map<string, { stop: AbortController; done: Promise<void>; state: { online: boolean; working: number; error?: string } }>()

  constructor(opts: { store: Store; vault?: Vault; fetch?: Fetch; engines?: Record<BridgeVendor, Engine>; home?: string; plugins?: string; browser?: Browser; log?: (message: string) => void; onChange?: () => void }) {
    this.store = opts.store
    this.fetch = opts.fetch ?? globalThis.fetch
    this.engines = opts.engines ?? ENGINES
    this.home = opts.home ?? join(homedir(), '.agent-im/bots')
    this.plugins = opts.plugins ?? join(import.meta.dirname, '../../../plugins')
    this.projects = new Projects(Object.values(this.engines), this.home)
    this.log = opts.log ?? (() => {})
    this.onChange = opts.onChange ?? (() => {})
    this.waker = new DesktopWaker({
      file: join(dirname(opts.store.file), 'waker.json'),
      vault: opts.vault ?? plain,
      fetch: this.fetch,
      engines: this.engines,
      enabled: () => this.store.bots.filter((b) => !b.disabled).map((b) => b.vendor),
      home: this.home,
      ...(opts.browser ? { browser: opts.browser } : {}),
      log: this.log,
      onChange: () => this.onChange(),
    })
  }

  start() {
    for (const bot of this.store.bots) if (!bot.disabled) this.launch(bot)
    this.waker.start()
  }

  /** 这台电脑上有哪些 Agent 可以接进来 */
  async scan(server: string): Promise<LocalAgent[]> {
    const engines = Object.entries(this.engines) as [BridgeVendor, Engine][]
    const found = await Promise.all(engines.map(async ([vendor, e]) => ((await find(e.command)) ? [{ vendor, id: '', name: VENDORS[vendor].label }] : [])))
    return [...found.flat(), ...(await Promise.all([scanOrca(), scanGateways(server)])).flat()]
  }

  /** OpenClaw、Hermes 里插件太旧、该更新的 */
  outdated(server: string): Promise<LocalAgent[]> {
    return outdatedGateways(server, this.plugins)
  }

  update(vendor: GatewayVendor, id: string): Promise<{ note?: string }> {
    return updateGateway({ fetch: this.fetch, plugins: this.plugins, vendor, id })
  }

  /** Orca 的 Bot 只记下在这台机器上，要等主人授权，所以没有 agentId */
  async connect(input: { server: string; code: string; vendor: BridgeVendor | GatewayVendor; id?: string }): Promise<{ agentId: string; note?: string }>
  async connect(input: { server: string; code: string; vendor: LocalAgent['vendor']; id?: string }): Promise<{ agentId?: string; note?: string }>
  async connect(input: { server: string; code: string; vendor: LocalAgent['vendor']; id?: string }): Promise<{ agentId?: string; note?: string }> {
    const server = input.server.replace(/\/+$/, '')
    const { vendor, code } = input
    if (vendor === 'orca') return place(this.fetch, server, code, input.id ?? '').then(() => ({}))
    if (!isBridge(vendor)) return attachGateway({ fetch: this.fetch, plugins: this.plugins, server, code, vendor, id: input.id ?? '' })
    const account = await pair(this.fetch, server, code, vendor)
    const bot: Bot = { ...account, vendor, dir: this.makeHome(account.name), sessions: {} }
    this.store.add(bot)
    this.launch(bot)
    return { agentId: bot.agentId }
  }

  /** 用名字当文件夹名，主人自己也找得到。断开后文件夹还在，用同一个名字再接进来就接着用 */
  private makeHome(name: string): string {
    const base = join(this.home, name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'bot')
    for (let n = 1; ; n++) {
      const dir = n > 1 ? `${base}-${n}` : base
      mkdirSync(dir, { recursive: true })
      const path = realpathSync(dir)
      if (!this.store.bots.some((b) => b.dir === path)) return path
    }
  }

  /** 从这台电脑上断开。WhatsAgent 里的身份和聊天记录不受影响 */
  async disconnect(agentId: string) {
    const r = this.running.get(agentId)
    r?.stop.abort()
    await r?.done
    this.store.remove(agentId)
    this.onChange()
  }

  /** 停用只是不再收消息，令牌、文件夹和上下文都留着。正在做的事会中断，重新启用时从头再来 */
  async setEnabled(agentId: string, enabled: boolean) {
    const bot = this.store.bots.find((b) => b.agentId === agentId)
    if (!bot) throw new Error('这台电脑上找不到它了，请重新扫描')
    if (enabled === !bot.disabled) return
    if (enabled) delete bot.disabled
    else bot.disabled = true
    this.store.save()
    this.onChange()
    const r = this.running.get(agentId)
    if (!enabled) r?.stop.abort()
    await r?.done
    // 等上一次停干净的这段时间里，可能又被停用、移除，或已经启动了
    if (enabled && !bot.disabled && this.store.bots.includes(bot) && !this.running.has(agentId)) this.launch(bot)
  }

  list(): LocalBot[] {
    return this.store.bots.map(({ agentId, name, vendor, dir, disabled }) => ({ agentId, name, vendor, dir, enabled: !disabled, online: false, working: 0, ...this.running.get(agentId)?.state }))
  }

  async stop() {
    this.waker.stop()
    for (const r of this.running.values()) r.stop.abort()
    await Promise.all([...this.running.values()].map((r) => r.done))
  }

  private launch(bot: Bot) {
    void this.projects.recent() // 提前查好，第一句话不用等
    const stop = new AbortController()
    const log = (message: string) => this.log(`[${bot.name}] ${message}`)
    const entry = { stop, state: { online: false, working: 0 }, done: Promise.resolve() }
    this.running.set(bot.agentId, entry)
    entry.done = run({
      bot,
      im: new Im(this.fetch, bot),
      engine: this.engines[bot.vendor],
      projects: () => this.projects.recent(),
      save: () => this.store.save(),
      log,
      changed: (state) => {
        entry.state = state
        this.onChange()
      },
      signal: stop.signal,
    })
      .catch((e) => {
        log(e.message)
        if (e instanceof Revoked) this.store.remove(bot.agentId)
      })
      .finally(() => {
        this.running.delete(bot.agentId)
        this.onChange()
      })
  }
}
