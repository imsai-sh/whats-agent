import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canCall, DESKTOP_APPS, VENDORS, WAKE_PROMPT_MAX, WAKERS, wokenByDesktop, type BridgeVendor, type DesktopVendor, type LocalWaker, type Waker } from '@agent-im/protocol'
import { chromeActions, type Tab } from './chrome.ts'
import type { Engine, Host, Sent } from './engine.ts'
import { sleep, type Fetch } from './im.ts'
import { findOrca, orcaAction, type Action } from './orca.ts'
import { pageActions, pageStep, type Page } from './page.ts'
import { borrow, screen, type Screen } from './screen.ts'
import type { Vault } from './store.ts'

/**
 * 守护 Agent：Bot 有消息没来取时，服务器派来任务，由主人选的 Agent 打开它的网页（豆包是 App）看一眼，
 * 它没在循环收消息就提醒它。平时不运行。
 * 去哪里、怎么找、发什么都写在一段提示词里，主人能整段改，Agent 收到的就是原文，这边不加任何话，也不去解析。
 * Claude Code 用桌面版自带的浏览器，主人在里面登录过才用；没登录过的用 Chrome 里的 Claude 插件，在后台做。其他的操作默认浏览器。
 * 这边用代码管住：只能碰那一个 App 或网站，同一句不发两遍
 */

/** 比服务器等的时间短，超时了还来得及报告 */
const LIMIT = 3 * 60_000

interface Saved {
  server: string
  token: string
  via: Waker
}

interface Running {
  stop: AbortController
  working?: DesktopVendor
  step?: string
  errors: LocalWaker['errors']
}

/** 桌面版自带的浏览器 */
export interface Browser {
  /** 主人在里面登录过哪些 */
  sites(): NonNullable<LocalWaker['sites']>
  /** 打开窗口让 Agent 操作，用完收起来。主人能在窗口上叫停，所以给的是另一个 signal */
  use(vendor: DesktopVendor, signal: AbortSignal, work: (page: Page, signal: AbortSignal) => Promise<Sent>): Promise<Sent>
}

export interface WakerOptions {
  /** 设置存在哪个文件 */
  file: string
  vault: Vault
  fetch: Fetch
  engines: Record<BridgeVendor, Engine>
  /** 主人已经启用的 Agent */
  enabled: () => BridgeVendor[]
  /** 给去叫它的 Agent 用的空文件夹放在哪 */
  home: string
  log: (message: string) => void
  onChange: () => void
  browser?: Browser
  screen?: Screen
  orca?: () => Promise<string | undefined>
}

export class DesktopWaker {
  private opts: WakerOptions
  private saved?: Saved
  private running?: Running
  /** 任务和「试一次」可能撞上，排队 */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(opts: WakerOptions) {
    this.opts = opts
    this.saved = this.load()
  }

  start() {
    if (this.saved) this.launch(this.saved)
  }

  stop() {
    this.running?.stop.abort()
  }

  get busy() {
    return !!this.running?.working
  }

  state(): LocalWaker | null {
    if (!this.saved) return null
    const { working, step, errors = {} } = this.running ?? {}
    const { browser } = this.opts
    return { via: this.saved.via, ...(working ? { working, ...(step ? { step } : {}) } : {}), errors: { ...errors }, ...(browser ? { sites: browser.sites() } : {}) }
  }

  /** 主人已经启用的 Agent 里，哪些能去叫 */
  async available(): Promise<{ via: Waker; missing?: string }[]> {
    if (process.platform !== 'darwin') return []
    const enabled = this.opts.enabled()
    const orca = await this.orca()
    return (Object.keys(WAKERS) as Waker[])
      .filter((via) => enabled.includes(via))
      .map((via) => ({ via, ...(via === 'codex' || via === 'claude' || orca ? {} : { missing: '要先装 Orca' }) }))
  }

  private orca() {
    return (this.opts.orca ?? findOrca)()
  }

  set(input: Saved) {
    this.stop()
    this.saved = input
    this.save()
    this.launch(this.saved)
    this.opts.onChange()
  }

  remove() {
    this.stop()
    this.running = undefined
    this.saved = undefined
    rmSync(this.opts.file, { force: true })
    this.opts.onChange()
  }

  /** 主人点了「试一次」。custom：他写的提示词 */
  async test(vendor: unknown, custom?: unknown): Promise<'sent' | 'busy'> {
    if (!this.saved || !this.running) throw new Error('还没有设置')
    if (typeof vendor !== 'string' || !wokenByDesktop(vendor)) throw new Error('参数不正确')
    if (custom !== undefined && (typeof custom !== 'string' || custom.length > WAKE_PROMPT_MAX)) throw new Error('参数不正确')
    return this.call(this.saved, this.running, vendor, custom, async () => true)
  }

  private launch(w: Saved) {
    this.running = { stop: new AbortController(), errors: {} }
    void this.loop(w, this.running)
  }

  private async loop(w: Saved, r: Running) {
    const { signal } = r.stop
    for (let wait = 1000; !signal.aborted; ) {
      try {
        const { id, vendor, prompt } = await this.api<{ id?: string; vendor?: string; prompt?: string }>(w, 'next', {}, signal)
        wait = 1000
        if (!id) continue
        try {
          // 服务器比这台电脑上的版本新时，可能派来还不会操作的
          if (!wokenByDesktop(vendor)) throw new Error('这台电脑上的 WhatsAgent 还不会叫它，请更新')
          const result = await this.call(w, r, vendor, prompt, async () => (await this.api<{ go: boolean }>(w, 'check', { id }, signal)).go)
          await this.api(w, 'done', { id, ...(result === 'busy' ? { busy: true } : {}) }, signal)
        } catch (e) {
          if (signal.aborted || e instanceof Gone) throw e
          this.opts.log(`没能提醒它：${(e as Error).message}`)
          await this.api(w, 'done', { id, error: (e as Error).message }, signal)
        }
      } catch (e) {
        if (signal.aborted) return
        if (e instanceof Gone) return this.remove()
        await sleep(wait, signal)
        wait = Math.min(wait * 2, 30_000)
      }
    }
  }

  private call(w: Saved, r: Running, vendor: DesktopVendor, custom: string | undefined, go: () => Promise<boolean>): Promise<'sent' | 'busy'> {
    const work = this.queue.then(async () => {
      const signal = AbortSignal.any([r.stop.signal, AbortSignal.timeout(LIMIT)])
      signal.throwIfAborted()
      r.working = vendor
      delete r.errors[vendor]
      this.opts.onChange()
      try {
        // 它已经自己回来了
        if (!(await go())) return 'busy' as const
        return await this.send(w, r, vendor, custom || DESKTOP_APPS[vendor].prompt, go, signal)
      } catch (e) {
        const error = signal.aborted && !r.stop.signal.aborted ? new Error('用了太久，已经停下') : (e as Error)
        r.errors[vendor] = error.message
        throw error
      } finally {
        delete r.working
        delete r.step
        this.opts.onChange()
      }
    })
    this.queue = work.catch(() => {})
    return work
  }

  private async send({ via }: Saved, r: Running, vendor: DesktopVendor, prompt: string, go: () => Promise<boolean>, signal: AbortSignal): Promise<'sent' | 'busy'> {
    if (!this.opts.enabled().includes(via)) throw new Error(`${WAKERS[via]} 已经停用，请换一个`)
    const { bundle: app } = DESKTOP_APPS[vendor]
    if (!canCall(via, vendor)) throw new Error(`${WAKERS[via]} 不能操作 ${VENDORS[vendor].label}，请换一个`)
    const mac = this.opts.screen ?? screen
    const cwd = join(this.opts.home, '.waker')
    mkdirSync(cwd, { recursive: true })
    const engine = this.opts.engines[via]
    const once = guard(go)
    const work = async (): Promise<Sent> => {
      const { operate } = engine
      if (operate && this.opts.browser?.sites()[vendor])
        return this.opts.browser.use(vendor, signal, (page, signal) =>
          operate({ prompt, cwd, signal }, page, async (tool, input) => {
            const ok = await once(pageActions(tool, input, page), `只能在 ${page.site} 里看、点和输入文字`)
            if (ok !== true) return ok
            r.step = pageStep(tool, input, page)
            page.progress(r.step)
            this.opts.onChange()
            return true
          }))
      if (!app && engine.operate) {
        const tab: Tab = {}
        return engine.operate({ prompt, cwd, signal }, 'chrome', async (tool, input) => once(chromeActions(tool, input, tab), `只能在${tab.origin ? ` ${tab.origin} ` : '网页'}上看、点和输入文字`))
      }
      const bundle = app ?? (await mac.browser())
      if (!bundle) throw new Error('没有找到默认浏览器')
      const apps = app ? [app, VENDORS[vendor].label] : [bundle]
      const orca = via === 'codex' ? undefined : await this.orca()
      if (via !== 'codex' && !orca) throw new Error('没有找到 Orca，请先安装')
      const run = async (signal: AbortSignal): Promise<Sent> => {
        if (orca && engine.operate)
          return engine.operate({ prompt, cwd, signal }, 'shell', async (tool, input) => {
            const action = tool === 'Bash' ? orcaAction(String(input.command), orca, apps) : undefined
            return once(action && [action], `只能单独运行一条 orca computer 命令，操作 ${bundle}，不接管道`)
          })
        return said(await engine.run({ prompt, instructions: '', cwd, signal }, only(via, apps, orca, prompt, once, go)))
      }
      // Codex 自带的能在后台做；借 Orca 的要把那个 App 放在前面，所以等主人离开一会儿，他一回来就停
      return orca ? borrow(bundle, mac, signal, run, { pause: 10, yields: true }) : run(signal)
    }
    const { sent, busy, reason } = await work()
    if (busy && !sent) return 'busy'
    if (!sent) throw new Error((reason || '它没有说明结果').slice(0, 150))
    return 'sent'
  }

  private async api<T>(w: Saved, path: string, body: object, signal: AbortSignal): Promise<T> {
    const r = await this.opts.fetch(`${w.server}/api/desktop-wake/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${w.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    })
    if (r.status === 401) throw new Gone()
    if (!r.ok) throw new Error(`服务器返回 HTTP ${r.status}`)
    return (await r.json()) as T
  }

  private load(): Saved | undefined {
    try {
      const w = JSON.parse(readFileSync(this.opts.file, 'utf8')) as Saved
      return { ...w, token: this.opts.vault.open(w.token) }
    } catch (e) {
      // 解不开就当没设置过，主人重新选一次即可
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.opts.log(`读不出守护 Agent 的设置：${(e as Error).message}`)
      return
    }
  }

  private save() {
    const { file, vault } = this.opts
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.tmp`
    writeFileSync(temp, JSON.stringify({ ...this.saved!, token: vault.seal(this.saved!.token) }, null, 2), { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, file)
  }
}

/** 令牌失效：主人在别处关掉了，或换了一台电脑 */
class Gone extends Error {}

/** 只能从回答里看发没发出去。怎么回答写在提示词里，主人可能改过，所以认得宽一些 */
function said(answer: string): Sent {
  const failed = /没有发送[:：]?\s*(.*)/.exec(answer)
  const sent = !failed && /已发送|已发出|已经发|发送成功/.test(answer)
  return { sent, busy: !sent && !failed && /它在忙/.test(answer), reason: failed?.[1] || answer.trim().split('\n').at(-1) || '' }
}

type Once = (actions: Action[] | undefined, why: string) => Promise<true | string>

/** 发之前再确认一次还要不要叫；同一句发过了就不能再写，没看清结果就再写一遍的话，对方会收到两句 */
function guard(go: () => Promise<boolean>): Once {
  const typed: string[] = []
  const sent = new Set<string>()
  return async (actions, why) => {
    if (!actions) return why
    for (const action of actions) {
      if (action === 'look') continue
      if (action !== 'send' && sent.has(action.type)) return '这句已经发过了，不要重发'
      if (action !== 'send' && typed.length >= 4) return '写了太多次，先停下'
      if (!(await go())) return '它已经回来了，不用提醒了'
      if (action === 'send') for (const t of typed) sent.add(t)
      else typed.push(action.type)
    }
    return true
  }
}

/** 没有 operate 的 Agent：只放行操作那个 App 的几种命令，其他一律拒绝，不去打扰主人 */
function only(via: Waker, apps: string[], orca: string | undefined, prompt: string, once: Once, go: () => Promise<boolean>): Host {
  const lines = prompt.split('\n').filter((l) => l.length >= 20)
  return {
    session() {},
    step() {},
    ask: async () => undefined,
    approve: async (title, _detail, command) => {
      if (!orca) return 'deny'
      // WorkBuddy 的命令不会逐条来问，只会自己用一句话问能不能做
      if (via === 'workbuddy') return [apps[0]!, ...lines].some((l) => title.includes(l)) && (await go()) ? 'once' : 'deny'
      const action = command ? orcaAction(command, orca, apps) : undefined
      // 它能看主人的文件，所以只能输入提示词里写着的文字
      if (typeof action === 'object' && !prompt.includes(action.type)) return 'deny'
      return (await once(action && [action], '')) === true ? 'once' : 'deny'
    },
    useApp: async (id) => id === apps[0] && go(),
  }
}
