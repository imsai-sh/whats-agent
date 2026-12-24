import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canCall, DESKTOP_APPS, WAKE_PROMPT_MAX, WAKERS, wakeSite, wokenByDesktop, type BridgeVendor, type DesktopVendor, type LocalWaker, type Waker } from '@agent-im/protocol'
import { chromeActions } from './chrome.ts'
import type { Engine, Host, Sent } from './engine.ts'
import { sleep, type Fetch } from './im.ts'
import { findOrca, orcaAction, type Action } from './orca.ts'
import { borrow, screen, type Screen } from './screen.ts'
import type { Vault } from './store.ts'

/**
 * 兜底唤醒：服务器派来任务，由主人选的 Agent 用 Computer Use 打开那个 Bot 的 App，替主人叫它一声。
 * 去哪里、怎么找、发什么都写在一段提示词里，主人能整段改，Agent 收到的就是原文，这边不加任何话。
 * 提示词里有网址就改用浏览器打开网页版，每个网站要主人先在这台电脑上同意。
 * 网页版：Claude Code 用 Chrome 里的 Claude 插件，在后台做；其他的操作默认浏览器。
 * 这边用代码管住：只能碰那一个 App 或网站，同一句不发两遍
 */

/** 比服务器等的时间短，超时了还来得及报告 */
const LIMIT = 3 * 60_000

interface Saved {
  server: string
  token: string
  via: Waker
  /** 主人同意过在浏览器里打开的网站 */
  sites?: string[]
}

interface Running {
  stop: AbortController
  working?: DesktopVendor
  errors: LocalWaker['errors']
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
    const { working, errors = {} } = this.running ?? {}
    return { via: this.saved.via, ...(working ? { working } : {}), errors: { ...errors } }
  }

  /** 主人已经启用的 Agent 里，哪些能去叫 */
  async available(): Promise<{ via: Waker; missing?: string }[]> {
    if (process.platform !== 'darwin') return []
    const enabled = this.opts.enabled()
    const orca = await this.orca()
    return (Object.keys(WAKERS) as Waker[])
      .filter((via) => enabled.includes(via))
      .map((via) => ({ via, ...(via === 'codex' || orca ? {} : { missing: '要先装 Orca' }) }))
  }

  private orca() {
    return (this.opts.orca ?? findOrca)()
  }

  set(input: Omit<Saved, 'sites'>) {
    this.stop()
    const { sites } = this.saved ?? {}
    this.saved = { ...input, ...(sites ? { sites } : {}) }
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

  /** 提示词要打开的网站里，主人还没同意过的 */
  newSite(prompt: string): string | undefined {
    const site = wakeSite(prompt)
    return site && !this.saved?.sites?.includes(site.origin) ? site.origin : undefined
  }

  allowSite(origin: string) {
    if (!this.saved) throw new Error('还没有设置')
    this.saved.sites = [...(this.saved.sites ?? []), origin]
    this.save()
  }

  /** 主人点了「试一次」。custom：他写的提示词 */
  async test(vendor: unknown, custom?: unknown) {
    if (!this.saved || !this.running) throw new Error('还没有设置')
    if (typeof vendor !== 'string' || !wokenByDesktop(vendor)) throw new Error('参数不正确')
    if (custom !== undefined && (typeof custom !== 'string' || custom.length > WAKE_PROMPT_MAX)) throw new Error('参数不正确')
    await this.call(this.saved, this.running, vendor, custom, async () => true)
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
          await this.call(w, r, vendor, prompt, async () => (await this.api<{ go: boolean }>(w, 'check', { id }, signal)).go)
          await this.api(w, 'done', { id }, signal)
        } catch (e) {
          if (signal.aborted || e instanceof Gone) throw e
          this.opts.log(`没能叫到它：${(e as Error).message}`)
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

  private call(w: Saved, r: Running, vendor: DesktopVendor, custom: string | undefined, go: () => Promise<boolean>): Promise<void> {
    const work = this.queue.then(async () => {
      const signal = AbortSignal.any([r.stop.signal, AbortSignal.timeout(LIMIT)])
      signal.throwIfAborted()
      r.working = vendor
      delete r.errors[vendor]
      this.opts.onChange()
      try {
        if (!(await go())) return
        await this.send(w, vendor, custom || DESKTOP_APPS[vendor].prompt, go, signal)
      } catch (e) {
        const error = signal.aborted && !r.stop.signal.aborted ? new Error('用了太久，已经停下') : (e as Error)
        r.errors[vendor] = error.message
        throw error
      } finally {
        delete r.working
        this.opts.onChange()
      }
    })
    this.queue = work.catch(() => {})
    return work
  }

  private async send({ via, sites }: Saved, vendor: DesktopVendor, prompt: string, go: () => Promise<boolean>, signal: AbortSignal) {
    if (!this.opts.enabled().includes(via)) throw new Error(`${WAKERS[via]} 已经停用，请换一个去叫`)
    const own = DESKTOP_APPS[vendor]
    if (!canCall(via, vendor)) throw new Error(`${WAKERS[via]} 不能操作 ${own.app}，请换一个去叫`)
    const mac = this.opts.screen ?? screen
    const site = wakeSite(prompt)
    if (site && !sites?.includes(site.origin)) throw new Error(`还没同意打开 ${site.host}，在这台电脑上点一次「试一次」`)
    const cwd = join(this.opts.home, '.waker')
    mkdirSync(cwd, { recursive: true })
    const engine = this.opts.engines[via]
    const once = guard(go)
    const work = async (): Promise<Sent> => {
      if (site && engine.operate)
        return engine.operate({ prompt, cwd, signal }, true, async (tool, input) => once(chromeActions(tool, input, site), `只能在 ${site.host} 上看、点和输入文字`))
      const browser = site && (await mac.browser())
      if (site && !browser) throw new Error('没有找到默认浏览器')
      const apps = browser ? [browser] : [own.bundle, own.app]
      const bundle = apps[0]!
      const orca = via === 'codex' ? undefined : await this.orca()
      if (via !== 'codex' && !orca) throw new Error('没有找到 Orca，请先安装')
      const run = async (signal: AbortSignal): Promise<Sent> => {
        if (site) await mac.open(site.href, bundle, !orca)
        if (orca && engine.operate)
          return engine.operate({ prompt, cwd, signal }, false, async (tool, input) => {
            const action = tool === 'Bash' ? orcaAction(String(input.command), orca, apps) : undefined
            return once(action && [action], `只能单独运行一条 orca computer 命令，操作 ${bundle}，不接管道`)
          })
        return said(await engine.run({ prompt, instructions: '', cwd, signal }, only(via, apps, orca, prompt, once, go)))
      }
      // Codex 自带的能在后台做；借 Orca 的要把那个 App 放在前面，所以等主人离开一会儿，他一回来就停
      return orca ? borrow(bundle, mac, signal, run, { pause: 10, yields: true }) : run(signal)
    }
    const { sent, reason } = await work()
    if (!sent) throw new Error((reason || '它没有说明结果').slice(0, 150))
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
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.opts.log(`读不出兜底唤醒的设置：${(e as Error).message}`)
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
  return { sent: !failed && /已发送|已发出|已经发|发送成功/.test(answer), reason: failed?.[1] || answer.trim().split('\n').at(-1) || '' }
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
      if (!(await go())) return '它已经回来了，不用叫了'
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
