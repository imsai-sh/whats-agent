import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { randomId, type DecisionOption, type TaskCard, type TaskStep } from '@agent-im/protocol'
import type { Engine, Host } from './engine.ts'
import { Rejected, Revoked, sleep, type Im } from './im.ts'
import { collect, type OutFile } from './outbox.ts'
import { shown } from './paths.ts'
import { chatInstructions, instructions, isGuest, NEED, prompt, type Incoming, type Room, type Session } from './prompt.ts'
import type { Bot } from './store.ts'

/** 收消息 → 交给本机 Agent 干活 → 把进度、要主人决定的事和结果发回会话。同一个会话一次只做一件事。 */

export interface RunnerOptions {
  bot: Bot
  im: Im
  engine: Engine
  /** 主人最近用过的项目，写进提示词 */
  projects(): Promise<string[]>
  /** 上下文 ID 或名字变了，存盘 */
  save(): void
  log(message: string): void
  /** 连上或断开、开始或做完一件事 */
  changed(state: { online: boolean; working: number; error?: string }): void
  signal: AbortSignal
}

/** 令牌失效时抛出 Revoked，signal 触发时正常返回，其他错误自己重试 */
export async function run(opts: RunnerOptions): Promise<void> {
  const { bot, im, signal } = opts
  const tasks = new Map<string, Task>()
  const jobs = new Set<Promise<void>>()
  let error: string | undefined = '正在连接…'
  const report = () => opts.changed({ online: !error, working: tasks.size, ...(error ? { error } : {}) })
  let wake = new AbortController()
  try {
    for (let wait = 1000; !signal.aborted; ) {
      try {
        const stopping = [...tasks.values()].filter((t) => t.stopped).map((t) => t.messageId)
        const got = await im.call<{ your_name?: string; messages: Incoming[]; conversations: Room[]; stop?: { message_id: string }[] }>(
          'wait_for_messages',
          // 刚连上时先不等，马上知道通不通
          { busy_conversations: [...tasks.keys()], stopping_tasks: stopping, timeout_seconds: error ? 0 : 30 },
          AbortSignal.any([signal, wake.signal]),
        )
        wait = 1000
        const renamed = !!got.your_name && got.your_name !== bot.name
        if (renamed) {
          bot.name = got.your_name!
          opts.save()
        }
        if (error || renamed) {
          error = undefined
          report()
        }
        const stop = new Set(got.stop?.map((s) => s.message_id))
        for (const t of tasks.values()) if (stop.has(t.messageId)) t.stop()
        // 停止请求指向没在跑的任务：它的触发消息还没确认，马上会重新投递，到时再停
        if (stop.size && ![...tasks.values()].some((t) => stop.has(t.messageId)) && !got.messages.length) await sleep(1000, signal)

        for (const m of got.messages) {
          const task = new Task(opts, m, got.conversations?.find((c) => c.conversation_id === m.conversation_id))
          tasks.set(m.conversation_id, task)
          report()
          const job = task
            .run()
            .catch((e) => opts.log(`处理消息出错：${e.message}`))
            .finally(() => {
              tasks.delete(m.conversation_id)
              jobs.delete(job)
              report()
              // 这个会话空出来了，马上重新去取它的下一条
              wake.abort()
              wake = new AbortController()
            })
          jobs.add(job)
        }
      } catch (e) {
        if (e instanceof Revoked) throw e
        if (signal.aborted || (e as Error).name === 'AbortError') continue
        error = `连不上服务器：${(e as Error).message}`
        report()
        await sleep(wait, signal)
        wait = Math.min(wait * 2, 30_000)
      }
    }
  } finally {
    for (const t of tasks.values()) t.quit()
    await Promise.allSettled(jobs)
    // 停用或退出：说一声，马上显示离线。连不上就算了，过一会儿服务端自己会发现
    if (signal.aborted && !error) await im.call('go_offline', {}, AbortSignal.timeout(2000)).catch(() => {})
  }
}

const FLUSH_MS = 700
/** 一直没开口也没动手时，过这么久先显示任务卡片。多数 Agent 这时已经回过「收到」了，卡片排在它后面 */
const SHOW_AFTER_MS = 10_000
/** 文件加起来不超过这么大时，和回答放在同一条消息里 */
const TOGETHER = 8 * 1024 * 1024
const UPLOAD_TIMEOUT = 5 * 60_000
const UPLOAD_TRIES = 3
/** 帮外人做事用的文件夹。和主人的分开，免得留下的文件影响主人以后的任务 */
const GUESTS = 'guests'

/** 陪外人聊天时用的：什么都不批，也不显示进度 */
const DENY_ALL: Host = { session() {}, step() {}, approve: async () => 'deny', ask: async () => undefined }

/** need：要主人点头才能接着做的事 */
type Outcome = { text: string; attached: OutFile[]; need?: string }

class Task implements Host {
  /** 任务卡片的消息 ID，还没显示卡片时为空 */
  messageId = ''
  stopped = false
  private opts: RunnerOptions
  private m: Incoming
  private room: Room | undefined
  private abort = new AbortController()
  /** 干完了，不再更新进度，准备把卡片换成回答 */
  private finished = new AbortController()
  private runId = randomId('', 9)
  private steps = new Map<string, TaskStep>()
  private status: TaskCard['status'] = 'running'
  private note = ''
  private shown = false
  private dirty = false
  private flushing: Promise<void> | undefined
  private allowAll = false
  /** 动手前先回的那一句，正在发或发完了 */
  private greeting: Promise<unknown> | undefined
  private questions = 0

  constructor(opts: RunnerOptions, m: Incoming, room?: Room) {
    this.opts = opts
    this.m = m
    this.room = room
  }

  /** 主人点了停止 */
  stop() {
    this.stopped = true
    this.abort.abort()
  }

  /** Bridge 要退出，或主人停用了它。不确认消息，再上线时会重新投递、重新开始 */
  quit() {
    this.abort.abort()
  }

  async run() {
    const { im, signal } = this.opts
    const { m } = this
    const show = setTimeout(() => this.update(), SHOW_AFTER_MS)
    const files = await mkdtemp(join(tmpdir(), 'agent-im-'))
    try {
      const { text, attached, need } = this.guest && !m.sender.approved_by_owner ? await this.chat() : await this.work(files)
      if (this.guest) this.remember({ aside: true })
      else this.remember({ seen: m.seq, aside: false })
      clearTimeout(show)
      this.finished.abort()
      await this.greeting
      await this.flushing
      const task = this.shown ? { key: this.key, steps: this.recentSteps } : undefined
      const chunks = text.trim().match(/[\s\S]{1,18000}/g) ?? [attached.length ? '' : '做完了。']
      const small = attached.reduce((n, f) => n + f.data.length, 0) <= TOGETHER
      // 只有文件、没有文字时，也要有一条来取代任务卡片
      const together = small ? attached : attached.slice(0, chunks[0] ? 0 : 1)
      for (const [i, chunk] of chunks.entries()) {
        await this.send({ text: chunk, idempotency_key: `reply:${this.turnId}:${i}`, ...(i === 0 && task ? { task } : {}) }, i === 0 ? together : [])
      }
      for (const [i, f] of attached.slice(together.length).entries()) await this.send({ text: '', idempotency_key: `file:${this.turnId}:${i}` }, [f])
      // 要动主人的东西才能回答：交给服务端去问，不占着会话等。先说话再出卡片
      if (need) await im.insist('ask_owner_first', { conversation_id: m.conversation_id, seq: m.seq, reason: need }, signal)
      // 卡片已经变成回答，不用再收尾
      this.shown = false
    } catch (e) {
      if (signal.aborted && !this.stopped) {
        this.note = '它已离线，再次上线后会重新开始'
        if (this.shown) await this.flush(AbortSignal.timeout(2000))
        return
      }
      if (e instanceof Revoked) throw e
      this.status = this.stopped ? 'stopped' : 'failed'
      if (!this.stopped) this.note = (e as Error).message.slice(0, 400)
      this.shown = true
    } finally {
      clearTimeout(show)
      await rm(files, { recursive: true, force: true }).catch(() => {})
    }
    await this.flushing
    if (this.shown) {
      for (const s of this.steps.values()) if (s.status === 'running') this.steps.set(s.id, { ...s, status: 'failed' })
      await im.insist('update_task', this.card(), signal).catch((e) => this.opts.log(`更新任务卡片失败：${e.message}`))
    }
    await im.insist('ack_message', { conversation_id: m.conversation_id, seq: m.seq }, signal)
  }

  /** 用全部工具干活 */
  private async work(files: string): Promise<Outcome> {
    const { bot, im, engine } = this.opts
    // 帮外人做的事不接着主人的上下文，也不留在里面
    const cwd = this.guest ? join(bot.dir, GUESTS) : bot.dir
    await mkdir(cwd, { recursive: true })
    const session: Session | undefined = this.guest ? undefined : bot.sessions[this.m.conversation_id]
    // 主人的事完全访问；替外人做的，主人同意的只是那一件，不能把整台电脑交出去
    const full = !this.guest
    const answer = await engine.run(
      {
        prompt: await prompt(im, this.m, session, (name, data) => saveFile(files, name, data)),
        instructions: instructions(bot.name, this.m, this.room, await this.opts.projects(), full),
        cwd,
        full,
        ...(session?.id ? { sessionId: session.id } : {}),
        signal: this.abort.signal,
      },
      this,
    )
    const { text, files: found, problems } = await collect(answer, cwd)
    const attached = await this.permitted(found)
    if (attached.length < found.length) problems.push('主人没有同意发文件')
    return { text: [text, ...problems.map((p) => `（${p}）`)].filter(Boolean).join('\n\n'), attached }
  }

  /** 只陪聊 */
  private async chat(): Promise<Outcome> {
    const { bot, im, engine } = this.opts
    const { m } = this
    const turn = { prompt: await prompt(im, m, undefined), instructions: chatInstructions(bot.name, m, this.room), signal: this.abort.signal }
    const answer = engine.chat ? await engine.chat(turn) : await inEmptyFolder((cwd) => engine.run({ ...turn, cwd }, DENY_ALL))
    const need = answer.match(NEED)?.[1]
    if (!need) return { text: answer, attached: [] }
    return { text: answer.replace(NEED, '').trim() || '这个要看我主人电脑上的东西，等他点头。', attached: [], need }
  }

  /** 群里有外人时，发出自己文件夹以外的文件要主人同意；看着像有密钥的、替外人做的，都要问 */
  private async permitted(files: OutFile[]): Promise<OutFile[]> {
    if (!files.length) return files
    const outsiders = files.every((f) => f.own) || (await this.outsiders())
    const ask = files.filter((f) => this.guest || f.secret || (!f.own && outsiders))
    if (!ask.length) return files
    const secret = ask.some((f) => f.secret) ? '，里面好像有密钥' : ''
    const title = `把${ask.length > 1 ? `「${ask[0]!.name}」等 ${ask.length} 个文件` : `「${ask[0]!.name}」`}发出来${secret}？`
    // 不走 approve：「这次任务都允许」说的是命令，不包括把文件发给别人
    const answer = await this.ask({
      title,
      detail: ask.map((f) => shown(this.opts.bot.dir, f.path)).join('\n'),
      options: [{ id: 'once', label: '允许', tone: 'primary' }, { id: 'deny', label: '拒绝', tone: 'danger' }],
    })
    return answer === 'once' ? files : files.filter((f) => !ask.includes(f))
  }

  /** 现在会话里有没有外人。任务做了很久，开始时没有不代表现在没有；查不到就当有 */
  private async outsiders(): Promise<boolean> {
    type Who = { is_you: boolean; is_your_owner: boolean; is_your_owners_agent?: boolean }
    const members = await this.opts.im.insist<Who[]>('list_members', { conversation_id: this.m.conversation_id }, this.abort.signal)
    return members.some((x) => !x.is_you && !x.is_your_owner && !x.is_your_owners_agent)
  }

  /** 发一条消息。带着文件时网络慢可能一直传不完，不能无限重试 */
  private async send(args: { text: string; idempotency_key: string; task?: object }, files: OutFile[]) {
    const { im, signal } = this.opts
    const message = { conversation_id: this.m.conversation_id, ...args }
    if (files.length) {
      const attachments = files.map((f) => ({ name: f.name, mime_type: f.mime, data_base64: f.data.toString('base64') }))
      for (let n = 1; ; n++) {
        try {
          return await im.call('send_message', { ...message, attachments }, signal, UPLOAD_TIMEOUT)
        } catch (e) {
          if (e instanceof Revoked || signal.aborted) throw e
          if (n === UPLOAD_TRIES || e instanceof Rejected) {
            this.opts.log(`文件没发出去：${(e as Error).message}`)
            break
          }
          await sleep(n * 2000, signal)
        }
      }
      const lost = `（${files.map((f) => `「${f.name}」`).join('、')}没能发出来）`
      message.text = [message.text, lost].filter(Boolean).join('\n\n')
    }
    await im.insist('send_message', message, signal)
  }

  // ---------- Host：本机 Agent 干活时会用到的 ----------

  session(id: string) {
    if (!this.guest) this.remember({ id })
  }

  /** 只发动手前的第一句，之后的看任务卡片 */
  say(text: string) {
    if (this.greeting || this.steps.size || !text.trim()) return
    // 只是打个招呼，里面提到谁都不算在叫他
    const message = { text: text.trim().replaceAll('@', '＠'), idempotency_key: `ack:${this.turnId}` }
    this.greeting = this.send(message, []).catch((e) => this.opts.log(`没能先回一句：${e.message}`))
  }

  step(step: TaskStep) {
    const prev = this.steps.get(step.id)
    this.steps.set(step.id, { ...prev, ...step })
    this.update()
  }

  async approve(title: string, detail?: string) {
    if (this.allowAll) return 'task' as const
    const choice = await this.ask({
      title,
      ...(detail ? { detail } : {}),
      options: [
        { id: 'once', label: '允许', tone: 'primary' },
        { id: 'task', label: '这次任务都允许' },
        { id: 'deny', label: '拒绝', tone: 'danger' },
      ],
    })
    if (choice === 'task') this.allowAll = true
    return choice === 'once' || choice === 'task' ? choice : ('deny' as const)
  }

  async ask({ title, detail, options }: { title: string; detail?: string; options: DecisionOption[] }) {
    const { im } = this.opts
    const { signal } = this.abort
    // 每次运行的 key 都不同：重启后重做时，不能沿用上一次的批准
    const args = { conversation_id: this.m.conversation_id, key: `${this.runId}:${++this.questions}`, title, detail, options }
    this.status = 'waiting'
    this.update()
    try {
      while (!signal.aborted) {
        const r = await im.insist<{ status: string; choice?: string }>('request_decision', { ...args, timeout_seconds: 50 }, signal)
        if (r.status !== 'pending') return r.choice
      }
    } catch (e) {
      if (!signal.aborted) throw e
      await im.call('request_decision', { ...args, cancel: true }, AbortSignal.timeout(3000)).catch(() => {})
    } finally {
      this.status = 'running'
      this.update()
    }
  }

  // ---------- 任务卡片 ----------

  private get guest() {
    return isGuest(this.m)
  }

  /** 外人的同一条消息可能处理两次：先陪聊，主人点头后再动手。两次各发各的 */
  private get turnId() {
    return `${this.m.message_id}${this.guest && this.m.sender.approved_by_owner ? ':approved' : ''}`
  }

  private remember(change: Partial<Session>) {
    const { bot, save } = this.opts
    const id = this.m.conversation_id
    bot.sessions[id] = { ...(bot.sessions[id] ?? { seen: 0 }), ...change }
    save()
  }

  private update() {
    const over = AbortSignal.any([this.abort.signal, this.finished.signal])
    if (over.aborted) return
    this.shown = true
    this.dirty = true
    this.flushing ??= (async () => {
      await this.greeting
      while (this.dirty && !over.aborted) {
        this.dirty = false
        await this.flush(this.abort.signal)
        await sleep(FLUSH_MS, over)
      }
      this.flushing = undefined
    })()
  }

  /** 进度偶尔发不出去没关系，下一次会带上完整内容 */
  private async flush(signal: AbortSignal) {
    try {
      const r = await this.opts.im.call<{ message_id: string; stop_requested: boolean }>('update_task', this.card(), signal)
      this.messageId = r.message_id
      // 上次运行时主人就点了停止
      if (r.stop_requested) this.stop()
    } catch (e) {
      if (!signal.aborted) this.opts.log(`更新任务卡片失败：${(e as Error).message}`)
      if (!(e instanceof Rejected)) this.dirty = true
    }
  }

  private get key() {
    return `task:${this.turnId}`
  }

  private get recentSteps() {
    return [...this.steps.values()].slice(-40)
  }

  private card() {
    return {
      conversation_id: this.m.conversation_id,
      key: this.key,
      title: this.m.text.replaceAll(`@${this.opts.bot.name}`, '').trim().split('\n', 1)[0]!.slice(0, 80) || '查看附件',
      title_is_request: true,
      status: this.status,
      steps: this.recentSteps,
      note: this.note,
      // 第一次更新：如果上次没做完就退出了，清掉那次的进度
      restart: !this.messageId,
    }
  }
}

async function inEmptyFolder<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-im-chat-'))
  try {
    return await use(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

async function saveFile(dir: string, name: string, data: Buffer) {
  const path = join(dir, `${randomId('', 3)}-${basename(name).replace(/[^\p{L}\p{N}._ -]/gu, '_')}`)
  await writeFile(path, data)
  return path
}
