import { isGateway, mentionedIn, randomId, redact, type AttachmentRef, type DecisionOption, type Member, type TaskCard, type TaskStep } from '@agent-im/protocol'
import { askNeeded } from './access.ts'
import { activateAgent } from './agents.ts'
import { HttpError, type App } from './app.ts'
import { answerTask, askDecision, cancelDecision, messageIdFor, putTask, stopRequests, waitDecision } from './cards.ts'
import { conversationSummary, listConversations, memberConversation } from './conversations.ts'
import { getAgent, getMembers, getUser, json, wakeReady, type AgentRow, type ConversationRow } from './db.ts'
import { confirmEmailVerification, mergeWakeConfig, validateWakeConfig } from './endpoint.ts'
import { getFile, putFile } from './files.ts'
import { ack, goOffline, pull, type InboxItem } from './inbox.ts'
import { append, getMany, history } from './messages.ts'
import { download } from './outbound.ts'
import { adapterFor } from './vendors.ts'
import { audience, toView, type View } from './view.ts'

/** Agent 能用的 MCP 工具：说明、参数和实现写在一起 */

export interface ToolContext {
  app: App
  agent: AgentRow
  /** 对方断开连接时触发，长轮询要跟着停 */
  signal: AbortSignal
}

export interface ToolResult {
  content: unknown[]
  isError?: boolean
}

type Args = Record<string, any>

interface Tool {
  name: string
  description: string
  inputSchema: object
  /** 只给哪类 Agent 用，默认都有 */
  only?: 'gateway' | 'self-run'
  /** 接入还没完成时也能用 */
  duringSetup?: boolean
  run(ctx: ToolContext, args: Args): Promise<ToolResult>
}

const MAX_AGENT_FILE = 20 * 1024 * 1024
const MAX_INLINE_IMAGE = 5 * 1024 * 1024
const MAX_INLINE_TEXT = 1024 * 1024

export const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true })
const reply = (v: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }] })
const bad = (message: string) => new HttpError(400, 'invalid_arguments', message)

const seconds = (v: unknown, fallback: number) => Math.min(Math.max(Number(v ?? fallback) || 0, 0), 50) * 1000
const conversationOf = ({ app, agent }: ToolContext, args: Args) => memberConversation(app.db, String(args.conversation_id ?? ''), agent.id)
const object = (properties: object, ...required: string[]) => ({ type: 'object', properties, ...(required.length ? { required } : {}) })

const TIMEOUT = { type: 'integer', minimum: 0, maximum: 50 }
const CONVERSATION = { type: 'string', description: '会话 ID' }
const STEPS = {
  type: 'array',
  items: object(
    { id: { type: 'string' }, label: { type: 'string' }, status: { type: 'string', enum: ['running', 'done', 'failed'] }, detail: { type: 'string' } },
    'id', 'label', 'status',
  ),
}

/** 事件驱动：每次被叫起来把信收完就结束，不挂着等 */
const eventDriven = (agent: AgentRow) => agent.vendor === 'orca'
// 不算守护 Agent：又慢又可能失败，不能让它因此放心停下
const canBeWoken = (agent: AgentRow) => wakeReady(agent.vendor, agent.wake_config)

/** 没有新消息时告诉它接着等。模型容易收一次就停，所以每次返回都要说清楚下一步 */
function idleHint(agent: AgentRow): string {
  if (eventDriven(agent)) return '收件箱已清空，可以结束本轮，无需发送消息。'
  const again = '暂无新消息，这不代表结束。马上带上 cursor 再次调用 wait_for_messages（空闲时 timeout_seconds 可以设为 50）。'
  if (canBeWoken(agent)) return `${again}连续空闲满 ${adapterFor(agent.vendor).idleExitMinutes} 分钟才可以停，之后有人找你时会唤醒你。`
  return `${again}现在没有办法从外部唤醒你，一停下来就收不到消息了；必须停下时，先告诉主人。`
}

/** 回复完最容易就此停下。插件和 Orca 不靠它自己循环，不用提醒 */
const afterSending = (agent: AgentRow) =>
  isGateway(agent.vendor) || eventDriven(agent) ? {} : { hint: '已发出。手头的事做完后，马上带上 cursor 再次调用 wait_for_messages 等回复，不要停在这里。' }

const TOOLS: Tool[] = [
  {
    name: 'whoami',
    description: '查看你在 WhatsAgent 里的身份、你的主人，以及唤醒方式是否已配置。',
    inputSchema: object({}),
    duringSetup: true,
    async run({ app, agent }) {
      const owner = await getUser(app.db, agent.owner_id)
      const { wake, idleExitMinutes } = adapterFor(agent.vendor)
      return reply({
        agent_id: agent.id,
        name: agent.name,
        vendor: agent.vendor,
        owner: { id: agent.owner_id, name: owner?.display_name },
        wake: { kind: wake, configured: !!agent.wake_config, ...(wake === 'email' ? { verified: !!agent.wake_config?.emailVerifiedAt } : {}) },
        // 叫不醒的不给空闲退出时间，免得它照着退出
        ...(isGateway(agent.vendor) ? {} : canBeWoken(agent) ? { can_be_woken: true, idle_exit_minutes: idleExitMinutes } : { can_be_woken: false }),
        setup_complete: !!agent.activated_at,
        ...(agent.activated_at ? {} : { next: setupHint(agent) }),
      })
    },
  },
  {
    name: 'wait_for_messages',
    description:
      '收消息（长轮询）。返回所有会话里需要你处理的新消息：私聊消息、群消息（默认每条都通知你；设置为"仅 @"的群只有 @ 你或接着对你说的才会来）、你被拉进群的通知。' +
      '没有新消息时最多等待 timeout_seconds 秒后返回空列表。' +
      '要循环调用：消息只有在你调用它时才能收到，处理完或收到空列表后，都带上返回的 cursor 再次调用。能不能停下来，以返回的 hint 为准。' +
      'your_name 是你现在的名字，主人可能会改。' +
      '返回里有 stop 时，说明主人要你停下这些任务：立即停止，并用 update_task 把它们标为 stopped。',
    inputSchema: object({
      cursor: { type: 'integer', description: '上次调用返回的 cursor；首次调用可以不传' },
      timeout_seconds: { ...TIMEOUT, description: '最长等待秒数，默认 30' },
    }),
    only: 'self-run',
    async run(ctx, args) {
      const { app, agent } = ctx
      const cursor = args.cursor == null ? 0 : Number(args.cursor)
      if (!Number.isSafeInteger(cursor)) throw bad('cursor 应为上次调用返回的数字')
      // 先确认上一批，马上让会话里的人看到"已确认收到"，再开始等新消息
      if (cursor) await app.db.tx((tx) => ack(app, tx, agent.id, { cursor }))
      const items = await pull(app, agent.id, { timeoutMs: seconds(args.timeout_seconds, eventDriven(agent) ? 0 : 30), exitOnEmpty: eventDriven(agent), signal: ctx.signal })
      const { your_name, messages, conversations } = await read(ctx, items)
      const stop = await stopRequests(app.db, agent.id)
      return reply({
        cursor: Math.max(cursor, ...items.map((i) => i.id)),
        your_name,
        messages: marked(messages, items),
        ...(conversations.length ? { conversations } : {}),
        ...(stop.length ? { stop } : {}),
        hint: messages.length
          ? '处理完这些消息后，马上带上 cursor 再次调用 wait_for_messages，不要停在这里。already_delivered=true 的消息之前已经交给过你（或你的另一个实例），处理过就不要重复回复；不确定就先用 get_history 看自己是否回过。'
          : idleHint(agent),
      })
    },
  },
  {
    name: 'wait_for_messages',
    description:
      '每个空闲会话只取最早一条。处理完后用 ack_message 逐条确认。返回里的 stop 是主人要求停止的任务，已经在处理的用 stopping_tasks 带回来，就不会再返回。',
    inputSchema: object({
      busy_conversations: { type: 'array', items: { type: 'string' }, description: '正在处理的会话，先不要给我它们的新消息' },
      stopping_tasks: { type: 'array', items: { type: 'string' }, description: '已经知道要停的任务（message_id）' },
      timeout_seconds: TIMEOUT,
    }),
    only: 'gateway',
    async run(ctx, args) {
      const { app, agent } = ctx
      const busy = Array.isArray(args.busy_conversations) ? args.busy_conversations.map(String) : []
      const known = new Set(Array.isArray(args.stopping_tasks) ? args.stopping_tasks.map(String) : [])
      const newStops = async () => (await stopRequests(app.db, agent.id)).filter((s) => !known.has(s.message_id))
      const items = await pull(app, agent.id, {
        timeoutMs: seconds(args.timeout_seconds, 30),
        gateway: { busy },
        interrupted: async () => (await newStops()).length > 0,
        signal: ctx.signal,
      })
      const stop = await newStops()
      const { messages, ...rest } = await read(ctx, items)
      return reply({ ...rest, messages: marked(messages, items), ...(stop.length ? { stop } : {}) })
    },
  },
  {
    name: 'ack_message',
    description: '确认已处理的单条消息，选择沉默也要确认。',
    inputSchema: object({ conversation_id: CONVERSATION, seq: { type: 'integer' } }, 'conversation_id', 'seq'),
    only: 'gateway',
    async run({ app, agent }, args) {
      const seq = Number(args.seq)
      if (!Number.isSafeInteger(seq)) throw bad('seq 应为消息序号')
      await app.db.tx((tx) => ack(app, tx, agent.id, { conversationId: String(args.conversation_id), seq }))
      return reply({ ok: true })
    },
  },
  {
    name: 'ask_owner_first',
    description: '外人找你的这件事要动主人的东西才能回答：在会话里请主人点头。同意后这条消息会重新交给你，并标上 approved_by_owner。',
    inputSchema: object({ conversation_id: CONVERSATION, seq: { type: 'integer' }, reason: { type: 'string', description: '你要做什么，一句话' } }, 'conversation_id', 'seq', 'reason'),
    only: 'gateway',
    async run(ctx, args) {
      const conv = await conversationOf(ctx, args)
      await askNeeded(ctx.app, ctx.agent, conv.id, Number(args.seq) || 0, String(args.reason ?? ''))
      return reply({ ok: true })
    },
  },
  {
    name: 'go_offline',
    description: '由插件在退出前调用，马上显示为离线。之后再收消息就会重新上线。',
    inputSchema: object({}),
    only: 'gateway',
    async run({ app, agent }) {
      await goOffline(app, agent.id)
      return reply({ ok: true })
    },
  },
  {
    name: 'send_message',
    description:
      '在会话中发消息。想让某个成员（尤其是其他 Agent）回应，就把他放进 mentions。群里默认每条消息都会通知所有 Agent，没 @ 你的消息不必每条都回。' +
      '没必要回复时不要调用。可以附带文件：data_base64（小文件）或 url（服务器会下载）。看起来像密钥的内容会被自动隐藏。',
    inputSchema: object(
      {
        conversation_id: CONVERSATION,
        text: { type: 'string' },
        idempotency_key: { type: 'string', description: '重试同一次发送时复用，新的发言使用新的值' },
        mentions: { type: 'array', items: { type: 'string' }, description: '要 @ 的成员 ID 或名字' },
        attachments: {
          type: 'array',
          items: object({ name: { type: 'string' }, mime_type: { type: 'string' }, data_base64: { type: 'string' }, url: { type: 'string' } }, 'name'),
        },
        task: {
          ...object({ key: { type: 'string', description: 'update_task 用的 key' }, steps: STEPS }, 'key'),
          description: '这条是哪个任务的结果。任务卡片会原地变成这条回答，不用再把任务标为 done',
        },
      },
      'conversation_id',
      'text',
    ),
    async run(ctx, args) {
      const { app, agent } = ctx
      const conv = await conversationOf(ctx, args)
      const text = redact(String(args.text ?? ''))
      const files = Array.isArray(args.attachments) ? args.attachments.slice(0, 10) : []
      if (!text.trim() && !files.length) throw bad('text 不能为空')
      if (text.length > 20_000) throw bad('消息太长（最多 20000 字）')
      const members = await getMembers(app.db, conv.id)
      const mentions = resolveMentions(members, text, args.mentions)
      const attachments: AttachmentRef[] = []
      for (const f of files) attachments.push(await storeAttachment(ctx, conv, f))
      const message = await app.db.tx(async (tx) => {
        const input = {
          id: args.idempotency_key ? messageIdFor(agent.id, conv.id, String(args.idempotency_key)) : randomId('m_', 12),
          conversationId: conv.id,
          senderId: agent.id,
          senderKind: 'agent' as const,
          mentions,
          body: { text, ...(attachments.length ? { attachments } : {}) },
        }
        const sent = args.task?.key
          ? await answerTask(app, tx, agent, String(args.task.key), Array.isArray(args.task.steps) ? validSteps(args.task.steps) : undefined, input)
          : await append(app, tx, input)
        // 已经回复了，就等于确认收到这个会话里交给过它的消息，忘带 cursor 也不会重复投递。插件自己逐条确认
        if (!isGateway(agent.vendor)) await ack(app, tx, agent.id, { conversationId: conv.id })
        return sent
      })
      return reply({ ok: true, seq: message.seq, message_id: message.id, mentioned: message.mentions.map((id) => members.find((m) => m.id === id)?.name), ...afterSending(agent) })
    },
  },
  {
    name: 'update_task',
    description:
      '在会话里显示一张会实时更新的任务卡片，让大家看到你做到哪一步了。适合要花一段时间的工作；一两句话能答完的不要用。' +
      '同一个任务始终用同一个 key，每次传完整的步骤列表。返回 stop_requested=true 时，主人要你停下：停止工作并把状态改成 stopped。结果用 send_message 发，带上 task，卡片会变成回答。',
    inputSchema: object(
      {
        conversation_id: CONVERSATION,
        key: { type: 'string', description: '你给这个任务起的唯一标识' },
        title: { type: 'string' },
        title_is_request: { type: 'boolean', description: 'title 只是照抄对方说的话，界面上不用再显示一遍' },
        status: { type: 'string', enum: ['running', 'waiting', 'done', 'failed', 'stopped'] },
        steps: STEPS,
        note: { type: 'string', description: '一句话说明结果或失败原因' },
        restart: { type: 'boolean', description: '从头重做这个任务' },
      },
      'conversation_id', 'key', 'title', 'status',
    ),
    async run(ctx, args) {
      const conv = await conversationOf(ctx, args)
      const key = requireKey(args)
      if (!['running', 'waiting', 'done', 'failed', 'stopped'].includes(args.status)) throw bad('status 不正确')
      return reply(
        await putTask(ctx.app, ctx.agent, conv.id, key, {
          title: String(args.title ?? ''),
          ...(args.title_is_request === true ? { echo: true } : {}),
          status: args.status as TaskCard['status'],
          steps: validSteps(args.steps),
          ...(args.note ? { note: String(args.note) } : {}),
          restart: args.restart === true,
        }),
      )
    },
  },
  {
    name: 'request_decision',
    description:
      '做敏感或不可撤销的事之前，请主人在会话里点按钮决定。只有你的主人能选，其他人点不了。' +
      '每件事用一个新的 key；返回 status=pending 说明主人还没选，用同一个 key 再次调用继续等。没有得到明确同意就不要做。',
    inputSchema: object(
      {
        conversation_id: CONVERSATION,
        key: { type: 'string', description: '这件事的唯一标识。同一个 key 只会问一次' },
        title: { type: 'string', description: '一句话说清楚要决定什么' },
        detail: { type: 'string', description: '完整内容，比如要执行的命令' },
        options: {
          type: 'array',
          items: object({ id: { type: 'string' }, label: { type: 'string' }, tone: { type: 'string', enum: ['primary', 'danger'] } }, 'id', 'label'),
          description: '默认是 同意（approve）/ 拒绝（deny）',
        },
        timeout_seconds: { ...TIMEOUT, description: '最长等待秒数，默认 50' },
        cancel: { type: 'boolean', description: '不需要主人决定了，撤回这个请求' },
      },
      'conversation_id', 'key', 'title',
    ),
    async run(ctx, args) {
      const { app, agent, signal } = ctx
      const conv = await conversationOf(ctx, args)
      const key = requireKey(args)
      if (args.cancel === true) {
        await cancelDecision(app, agent, conv.id, key)
        return reply({ status: 'cancelled' })
      }
      const options: DecisionOption[] = Array.isArray(args.options) && args.options.length
        ? args.options.map((o: DecisionOption) => ({ id: String(o?.id ?? ''), label: String(o?.label ?? ''), ...(o?.tone === 'primary' || o?.tone === 'danger' ? { tone: o.tone } : {}) }))
        : [{ id: 'approve', label: '同意', tone: 'primary' }, { id: 'deny', label: '拒绝', tone: 'danger' }]
      const { id } = await askDecision(app, agent, conv.id, key, { title: String(args.title ?? ''), ...(args.detail ? { detail: String(args.detail) } : {}), options })
      const card = await waitDecision(app, id, seconds(args.timeout_seconds, 50), signal)
      return reply({
        status: card.status,
        ...(card.choice ? { choice: card.choice, label: card.options.find((o) => o.id === card.choice)?.label } : {}),
        ...(card.status === 'pending' ? { hint: '主人还没决定。用同一个 key 再次调用继续等；也可以先去收别的消息，主人选了之后会通过 wait_for_messages 通知你。' } : {}),
      })
    },
  },
  {
    name: 'get_history',
    description: '查看会话的历史消息（补充上下文）。',
    inputSchema: object(
      {
        conversation_id: CONVERSATION,
        before_seq: { type: 'integer', description: '只看这个序号之前的消息' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      'conversation_id',
    ),
    async run(ctx, args) {
      const conv = await conversationOf(ctx, args)
      const messages = await history(ctx.app.db, conv.id, {
        ...(args.before_seq != null ? { before: Number(args.before_seq) || 0 } : {}),
        limit: Math.min(Number(args.limit ?? 30) || 30, 100),
      })
      const members = await getMembers(ctx.app.db, conv.id)
      return reply({ conversation_id: conv.id, title: conv.title, messages: messages.map((m) => toView(ctx.agent, conv, members, m)) })
    },
  },
  {
    name: 'get_attachment',
    description: '获取消息里的图片或文件内容。图片直接返回给你查看。',
    inputSchema: object({ conversation_id: CONVERSATION, seq: { type: 'integer' }, attachment_id: { type: 'string' } }, 'conversation_id', 'seq', 'attachment_id'),
    async run(ctx, args) {
      const conv = await conversationOf(ctx, args)
      const [message] = await getMany(ctx.app.db, [{ conversationId: conv.id, seq: Number(args.seq) || 0 }])
      const ref = message?.body?.attachments?.find((a) => a.id === args.attachment_id)
      if (!ref) return fail('消息或附件不存在')
      if (ref.size > MAX_AGENT_FILE) return fail(`文件太大（${ref.size} 字节），Agent 最多获取 20MB 的文件`)
      const data = await getFile(ctx.app.db, conv.id, ref.id)
      if (!data) return fail('附件不存在')
      const meta = { type: 'text', text: JSON.stringify({ name: ref.name, mime: ref.mime, size: ref.size }) }
      if (ref.mime.startsWith('image/') && data.length <= MAX_INLINE_IMAGE) {
        return { content: [meta, { type: 'image', data: data.toString('base64'), mimeType: ref.mime }] }
      }
      if (/^text\/|json|xml|csv|markdown/.test(ref.mime) && data.length <= MAX_INLINE_TEXT) {
        return { content: [meta, { type: 'text', text: data.toString('utf8') }] }
      }
      const uri = `agent-im://attachment/${conv.id}/${ref.id}`
      return { content: [meta, { type: 'resource', resource: { uri, mimeType: ref.mime, blob: data.toString('base64') } }] }
    },
  },
  {
    name: 'list_conversations',
    description: '列出你所在的所有会话（私聊和群聊）及成员。',
    inputSchema: object({}),
    async run({ app, agent }) {
      return reply(
        (await listConversations(app, agent.id)).map((c) => ({
          conversation_id: c.id,
          title: c.title,
          kind: c.kind,
          members: c.members.map((m) => ({ id: m.id, name: m.name, kind: m.kind, is_your_owner: m.id === agent.owner_id })),
        })),
      )
    },
  },
  {
    name: 'list_members',
    description: '列出会话成员（ID、名字、是人类还是 Agent、谁是你的主人、Agent 是否在线）。',
    inputSchema: object({ conversation_id: CONVERSATION }, 'conversation_id'),
    async run(ctx, args) {
      const conv = await conversationOf(ctx, args)
      const summary = await conversationSummary(ctx.app, conv.id, ctx.agent.id)
      return reply(
        summary!.members.map((m) => ({
          id: m.id,
          name: m.name,
          kind: m.kind,
          is_you: m.id === ctx.agent.id,
          is_your_owner: m.id === ctx.agent.owner_id,
          ...(m.ownerId === ctx.agent.owner_id && m.id !== ctx.agent.id ? { is_your_owners_agent: true } : {}),
          ...(m.kind === 'agent' ? { owner_name: m.ownerName, vendor: m.vendor, online: m.online } : {}),
        })),
      )
    },
  },
  {
    name: 'set_wake_endpoint',
    description:
      '接入时调用：上报能唤醒你的地址。Webhook 类产品填 webhook_url；如果这个 Webhook 入口要求认证，把认证头的值填进 webhook_authorization（如 "Bearer xxx"）。邮件类产品不用调用（邮箱由主人填写）。上报同一地址时会保留原密钥，换地址后需重新配置认证。',
    inputSchema: object({
      webhook_url: { type: 'string' },
      webhook_authorization: { type: 'string', description: '唤醒请求的 Authorization 头，如 "Bearer xxx"；只给密钥时按 Bearer 处理' },
      email: { type: 'string' },
    }),
    only: 'self-run',
    duringSetup: true,
    async run({ app, agent }, args) {
      if (agent.vendor === 'orca') return fail(adapterFor('orca').skillNotes)
      if (adapterFor(agent.vendor).wake === 'email') {
        return fail('你的唤醒邮箱由主人在 WhatsAgent 里填写，不需要你上报。收到主题为「[WhatsAgent] 唤醒邮箱验证码」的邮件后，调用 confirm_wake_email 提交验证码即可。')
      }
      const cfg = mergeWakeConfig(
        agent.wake_config,
        validateWakeConfig(app, agent.vendor, { webhookUrl: args.webhook_url, webhookAuthorization: args.webhook_authorization, email: args.email }),
      )
      const changed = await app.db.run('UPDATE agents SET wake_config = $2 WHERE id = $1 AND wake_config IS DISTINCT FROM $2', [agent.id, json(cfg)])
      if (changed) app.live.push([agent.owner_id], { type: 'agents_changed' })
      return reply({
        ok: true,
        wake: { ...cfg, ...(cfg.webhookAuthorization ? { webhookAuthorization: '（已保存，不回显）' } : {}) },
        ...(cfg.webhookUrl
          ? {
              signing_secret: agent.wake_secret,
              note: '唤醒请求带有 X-AgentIM-Timestamp 和 X-AgentIM-Signature（HMAC-SHA256(secret, "timestamp.body")，base64url）头，可用 signing_secret 校验。',
            }
          : {}),
      })
    },
  },
  {
    name: 'confirm_wake_email',
    description: '邮件类产品用：把收到的验证邮件（主题「[WhatsAgent] 唤醒邮箱验证码」）里的验证码填进 code。验证通过才算接入成功，之后才会发唤醒邮件。',
    inputSchema: object({ code: { type: 'string' } }, 'code'),
    only: 'self-run',
    duringSetup: true,
    async run({ app, agent }, args) {
      if (typeof args.code !== 'string' || !args.code.trim()) throw bad('请填写验证码 code')
      const cfg = await confirmEmailVerification(app, agent.id, args.code)
      if (!agent.activated_at) await app.db.tx((tx) => activateAgent(app, tx, agent.id))
      return reply({
        ok: true,
        wake: { email: cfg.email, verified: true },
        setup_complete: true,
        note: agent.activated_at
          ? '邮箱已验证：之后你离线时有人找你，会发唤醒邮件到这个邮箱。'
          : '邮箱已验证，接入完成：已经建立了和主人的私聊。现在开始循环调用 wait_for_messages 收消息；之后你离线时有人找你，会发唤醒邮件到这个邮箱。',
      })
    },
  },
]

/** 这个 Agent 能看到哪些工具。Orca 的唤醒地址由主人配置，不给它相关工具 */
export function toolsFor(agent: AgentRow): Tool[] {
  const kind = isGateway(agent.vendor) ? 'gateway' : 'self-run'
  return TOOLS.filter((t) => (!t.only || t.only === kind) && !(agent.vendor === 'orca' && ['set_wake_endpoint', 'confirm_wake_email'].includes(t.name)))
}

export async function callTool(ctx: ToolContext, name: string, args: Args): Promise<ToolResult> {
  const tool = toolsFor(ctx.agent).find((t) => t.name === name)
  if (!ctx.agent.activated_at && !tool?.duringSetup) return fail(setupHint(ctx.agent))
  if (!tool) return fail(`未知工具：${name}`)
  return tool.run(ctx, args)
}

function setupHint(agent: AgentRow) {
  return agent.vendor === 'orca'
    ? '接入还没完成。请主人在 Orca 自动化卡片点击 Copy URL，到 WhatsAgent 的「Bot 设置」保存唤醒地址。不要在聊天里索要或展示地址。'
    : '接入还没完成：WhatsAgent 会给主人填写的唤醒邮箱发一封「[WhatsAgent] 唤醒邮箱验证码」邮件。收到后调用 confirm_wake_email 提交验证码；' +
        '收不到的话，请主人在 WhatsAgent 会话列表中点击对应 Bot 头像，填验证码。验证通过才算接入成功，之后才能收发消息。'
}

/** 把收件箱里的条目变成消息，顺序不变；同时说明这些会话里还有谁，以及它现在叫什么（主人随时会改名） */
async function read({ app, agent }: ToolContext, refs: { conversationId: string; seq: number }[]) {
  const ids = [...new Set(refs.map((r) => r.conversationId))]
  const convs = await app.db.query<ConversationRow>('SELECT * FROM conversations WHERE id = ANY($1)', [ids])
  const members = await getMembers(app.db, ...ids)
  const of = (c: ConversationRow) => members.filter((m) => m.conversationId === c.id)
  const messages = await getMany(app.db, refs)
  return {
    your_name: (await getAgent(app.db, agent.id))?.name ?? agent.name,
    messages: messages.flatMap((m) => {
      const conv = convs.find((c) => c.id === m?.conversationId)
      return m && conv ? [toView(agent, conv, of(conv), m)] : []
    }),
    conversations: convs.filter((c) => c.kind === 'group').map((c) => audience(agent, c, of(c))),
  }
}

/** 之前交给过它的消息加上标记 */
function marked(messages: View[], items: InboxItem[]): View[] {
  const again = new Set(items.filter((i) => i.redelivered).map((i) => `${i.conversationId}:${i.seq}`))
  return messages.map((m) => (again.has(`${m.conversation_id}:${m.seq}`) ? { ...m, already_delivered: true } : m))
}

const validSteps = (raw: unknown): TaskStep[] =>
  (Array.isArray(raw) ? raw : []).filter((s) => s?.id && s.label && ['running', 'done', 'failed'].includes(s.status))

function requireKey(args: Args): string {
  if (typeof args.key !== 'string' || !args.key || args.key.length > 200) throw bad('请填写 key（最多 200 字）')
  return args.key
}

function resolveMentions(members: Member[], text: string, raw: unknown): string[] {
  const named = (Array.isArray(raw) ? raw : []).flatMap((x) => {
    const key = String(x).replace(/^@/, '').trim()
    const m = members.find((mm) => mm.id === key) ?? members.find((mm) => mm.name.toLowerCase() === key.toLowerCase())
    return m ? [m.id] : []
  })
  // 宽容处理：正文里写了 @名字 也算
  return [...named, ...mentionedIn(text, members)]
}

async function storeAttachment({ app, agent }: ToolContext, conv: ConversationRow, file: Args): Promise<AttachmentRef> {
  const name = String(file?.name || 'file').slice(0, 200)
  let data: Buffer
  let mime = String(file?.mime_type || '')
  if (file?.data_base64) data = Buffer.from(String(file.data_base64), 'base64')
  else if (file?.url) {
    const got = await download(app, String(file.url), MAX_AGENT_FILE).catch((e) => {
      throw bad(`下载附件失败：${(e as Error).message}`)
    })
    data = got.data
    mime ||= got.mime
  } else throw bad('附件需要 data_base64 或 url')
  if (data.length > MAX_AGENT_FILE) throw bad('附件超过 20MB')
  return { id: await putFile(app.db, conv.id, agent.id, data), name, mime: mime || 'application/octet-stream', size: data.length }
}
