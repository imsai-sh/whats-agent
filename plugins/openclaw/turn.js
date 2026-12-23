/** 一条消息的处理过程，对应会话里的一张任务卡片 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Rejected, Revoked, split } from './client.js'

const SHOW_AFTER = 2500 // 很快就能答完的不显示任务卡片
const FLUSH_EVERY = 700

// 工具名 → 说明文字、拿哪个参数当补充
const STEPS = {
  exec: ['运行', 'command'], bash: ['运行', 'command'], process: ['管理后台进程'],
  read: ['读取', 'path'], write: ['写入', 'path'], edit: ['修改', 'path'], apply_patch: ['修改文件'],
  web_search: ['搜索网页', 'query'], web_fetch: ['打开网页', 'url'], browser: ['操作浏览器'], canvas: ['更新画布'],
  image: ['查看图片'], image_generate: ['生成图片', 'prompt'], video_generate: ['生成视频', 'prompt'], tts: ['生成语音'], pdf: ['阅读 PDF'],
  memory_search: ['查找记忆', 'query'], memory_get: ['查找记忆'], cron: ['安排定时任务'], automations: ['安排定时任务'],
  sessions_spawn: ['子任务：', 'task'], message: ['发消息'], agent_im_send: ['发消息'], agent_im_history: ['查看聊天记录'],
}
const HIDDEN = new Set(['wait', 'agent_im_list', 'session_status', 'sessions_yield', 'update_plan', 'tool_search'])

/** 用一句话说明这一步在做什么。返回 undefined 的不显示 */
function describe(tool, args) {
  if (HIDDEN.has(tool)) return
  // 工具多的时候 OpenClaw 让模型写一段代码来调用它们，里面每次调用还会单独报上来
  if (tool === 'exec' && args?.code) return args.title?.trim().slice(0, 200) || '运行脚本'
  const [label, key] = STEPS[tool] ?? [tool]
  const value = key && args?.[key]
  if (typeof value !== 'string' || !value.trim()) return label
  const text = value.trim().split('\n', 1)[0].replaceAll(homedir(), '~')
  // 收到的附件存在很深的缓存目录里，太长的路径只留文件名
  return `${label} ${key === 'path' && text.length > 60 ? basename(text) : text}`.slice(0, 200)
}

export class Turn {
  steps = new Map()
  status = 'running'
  note = ''
  sent = 0
  cardId // 卡片已经显示出来
  answered = false
  over = false
  waiting = new Set() // 等主人决定的事
  appeared = Promise.withResolvers()
  control = new AbortController()

  constructor(im, message, { title, log }) {
    this.im = im
    this.m = message
    this.id = message.message_id
    // OpenClaw 不认同一个消息 ID 再来一次，重新投递的要换一个
    this.eventId = message.already_delivered ? `${this.id}:${randomUUID().slice(0, 8)}` : this.id
    this.cid = message.conversation_id
    this.key = `task:${this.id}`
    this.title = title
    this.log = log
    this.byOwner = message.sender.is_your_owner
    // 要显示卡片，可能还在路上。上次没做完的，上次的卡片还在，要一起收尾
    this.shown = !!message.already_delivered
    // 没点名叫它的、别的 Agent 说的，都可以不回答：真动手了才显示
    const addressed = (message.mentions_you || message.follow_up) && message.sender.kind !== 'agent'
    if (message.conversation_kind !== 'group' || addressed) this.timer = setTimeout(() => this.update(), SHOW_AFTER)
  }

  // ---------- 任务卡片 ----------

  tool({ toolCallId, name, phase, args }) {
    const label = name && describe(name, args)
    if (!label) return
    const id = toolCallId ?? label
    const known = this.steps.get(id)
    // 后面的更新不一定带参数，别把说明改短了
    if (known && !args) return
    const detail = typeof args?.command === 'string' ? { detail: args.command } : {}
    this.step(id, { label, status: known?.status ?? 'running', ...detail }, phase)
  }

  item({ toolCallId, itemId, phase, status, name }) {
    const id = [toolCallId, itemId].find((x) => this.steps.has(x))
    if (!id) return this.tool({ toolCallId, name, phase })
    if (phase === 'end' || ['completed', 'failed', 'blocked'].includes(status)) {
      this.step(id, { status: status && status !== 'completed' ? 'failed' : 'done' })
    }
  }

  step(id, change) {
    this.steps.set(id, { ...this.steps.get(id), id, ...change })
    this.update()
  }

  /** 要问主人了。先等卡片出现：它第一次出现时会撤回之前没答复的提问 */
  async wait(what) {
    this.waiting.add(what)
    this.status = 'waiting'
    this.update()
    await this.appeared.promise
  }

  resume(what) {
    this.waiting.delete(what)
    if (this.waiting.size || this.status !== 'waiting') return
    this.status = 'running'
    this.update()
  }

  update() {
    if (this.over || this.answered) return
    this.shown = true
    this.dirty = true
    this.flushing ??= this.flush().finally(() => (this.flushing = undefined))
  }

  recentSteps() {
    return [...this.steps.values()].slice(-40)
  }

  card() {
    return {
      conversation_id: this.cid, key: this.key, title: this.title, title_is_request: true,
      status: this.status, steps: this.recentSteps(), note: this.note, restart: !this.cardId,
    }
  }

  async flush() {
    while (this.dirty && !this.answered) {
      this.dirty = false
      try {
        const r = await this.im.call('update_task', this.card())
        this.cardId = r.message_id
        this.appeared.resolve()
        if (r.stop_requested) this.stop() // 上次运行时主人就点了停止
      } catch (e) {
        if (e instanceof Revoked) return this.appeared.resolve()
        if (e instanceof Rejected) {
          this.log.warn(`任务卡片没更新：${e.message}`)
          this.appeared.resolve()
        } else this.dirty = true // 下一次会带上完整内容
      }
      await sleep(FLUSH_EVERY)
    }
  }

  /** 不再更新进度。先等正在路上的那次更新落地，免得它盖掉最后的状态 */
  async settle() {
    clearTimeout(this.timer)
    this.answered = true
    this.appeared.resolve()
    await this.flushing
  }

  // ---------- 发言 ----------

  /** 回答。第一条会让任务卡片原地变成它 */
  async answer(text, attachments = []) {
    await this.settle()
    const ids = []
    const chunks = split(text)
    for (const [i, chunk] of chunks.entries()) {
      const r = await this.im.insist('send_message', {
        conversation_id: this.cid, text: chunk, idempotency_key: `reply:${this.id}:${this.sent}`,
        ...(this.shown ? { task: { key: this.key, steps: this.recentSteps() } } : {}),
        ...(attachments.length && i === chunks.length - 1 ? { attachments } : {}),
      })
      ids.push(r.message_id)
      this.sent++
      this.shown = false // 卡片已经变成回答，不用再收尾
    }
    return ids
  }

  // ---------- 收尾 ----------

  ack() {
    return this.im.insist('ack_message', { conversation_id: this.cid, seq: this.m.seq }).catch((e) => this.log.warn(`消息没能确认：${e.message}`))
  }

  /** 主人点了停止：OpenClaw 会打断模型和正在跑的命令 */
  stop() {
    if (this.over || this.stopped) return
    this.stopped = true
    this.control.abort(new Error('主人点了停止'))
  }

  /** 无论结果如何都确认这条消息：重做一遍多半还是同样的结果，要不要重试由主人决定 */
  async finish(status, note = '') {
    this.over = true
    await this.settle()
    if (this.shown || status === 'failed') {
      this.status = status
      this.note = note
      for (const s of this.steps.values()) if (s.status === 'running') s.status = status === 'done' ? 'done' : 'failed'
      await this.im.insist('update_task', this.card()).catch((e) => this.log.warn(`任务卡片没更新：${e.message}`))
    }
    await this.ack()
  }

  /** Gateway 要退出。不确认消息，再上线时会重新投递、重新开始 */
  async abandon() {
    this.over = this.abandoned = true
    await this.settle()
    if (!this.shown || !this.cardId) return
    this.note = '它已离线，再次上线后会重新开始'
    await this.im.call('update_task', this.card())
  }
}
