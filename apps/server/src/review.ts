import { randomId } from '@agent-im/protocol'
import type { App } from './app.ts'
import { activateAgent } from './agents.ts'
import { createConversation } from './conversations.ts'
import type { AgentRow, UserRow } from './db.ts'
import { sha256 } from './hash.ts'
import { append } from './messages.ts'

/**
 * 应用商店审核用的演示账号。真的 Agent 要审核员自己有别家的账号，所以给一个登录就能用的账号，里面有两个写明是演示的 Bot：
 * 只会照脚本回复，不接任何 AI，也不会真的执行什么。它们和别的 Agent 一样走 /mcp，任务进度、请主人决定都是真的流程。
 * 配置了 REVIEW_EMAIL 和 REVIEW_CODE 才有。每次用它登录都会把缺的补齐，审核员删了账号也能重新来。
 */

const CAST = { helper: '演示助手', engineer: '演示工程师' } as const
type Role = keyof typeof CAST

const HELLO: Record<Role, string> = {
  helper: '你好，我是演示 Bot，按写好的脚本回复。\nHi! I am a scripted demo bot.\n\n发一句 **整理待办** 看任务进度。\nSend **plan** to see live task progress.',
  engineer: '你好，我是演示 Bot，不会真的运行命令。\nHi! I am a scripted demo bot and never run real commands.\n\n- 发 **跑一下测试** 看任务进度 / send **test**\n- 发 **部署** 看我怎么请你批准 / send **deploy** to try the approval card',
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
  })

export interface Review {
  prepare(): Promise<void>
  stop(): void
}

export function startReview(app: App, email: string): Review {
  const stopping = new AbortController()
  const running = new Set<string>()
  let preparing: Promise<void> | undefined

  const account = async (mail: string, name: string) =>
    (await app.db.one<UserRow>(
      `INSERT INTO users (id, username, display_name, email, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE SET email = excluded.email RETURNING *`,
      [randomId('u_', 12), `im_${randomId('', 8).replace(/-/g, '_').toLowerCase()}`, name, mail, Date.now()],
    ))!

  async function prepare() {
    const me = await account(email, '审核员')
    const friend = await account(`friend.${email}`, '林小满')
    const bots = {} as Record<Role, AgentRow>
    for (const role of Object.keys(CAST) as Role[]) {
      const token = randomId('aim_', 32)
      const known = await app.db.one<AgentRow>('SELECT * FROM agents WHERE owner_id = $1 AND name = $2 AND revoked_at IS NULL', [me.id, CAST[role]])
      if (known && running.has(known.id)) {
        bots[role] = known
        continue
      }
      const bot = known ?? (await app.db.one<AgentRow>(
        `INSERT INTO agents (id, owner_id, vendor, name, wake_secret, created_at) VALUES ($1, $2, 'custom', $3, $4, $5) RETURNING *`,
        [randomId('a_', 12), me.id, CAST[role], randomId('whsec_', 24), Date.now()],
      ))!
      await app.db.run('UPDATE agents SET token_hash = $2 WHERE id = $1', [bot.id, sha256(token)])
      bots[role] = bot
      if (!known) await app.db.tx((tx) => activateAgent(app, tx, bot.id))
      void listen(role, bot.id, token)
      const chat = (await app.db.one('SELECT id, last_seq FROM conversations WHERE direct_key = $1', [[me.id, bot.id].sort().join(':')]))!
      if (!known) await say(chat.id, bot.id, 'agent', HELLO[role])
    }
    if (await app.db.one('SELECT 1 FROM members WHERE member_id = $1 AND conversation_id IN (SELECT conversation_id FROM members WHERE member_id = $2)', [me.id, friend.id])) return
    const { id } = await app.db.tx((tx) =>
      createConversation(app, tx, me.id, {
        kind: 'group', title: '周五上线', notifyMode: 'mention',
        members: [{ id: friend.id, kind: 'human' }, { id: bots.helper.id, kind: 'agent' }, { id: bots.engineer.id, kind: 'agent' }],
      }),
    )
    await say(id, friend.id, 'human', '登录页在小屏手机上，按钮会被键盘挡住')
    await say(id, bots.helper.id, 'agent', '键盘弹出时按钮没有跟着上移。可以让 **@演示工程师** 改一下，再跑一遍测试。')
  }

  const say = (conversationId: string, senderId: string, senderKind: 'human' | 'agent', text: string) =>
    app.db.tx((tx) => append(app, tx, { id: randomId('m_', 12), conversationId, senderId, senderKind, body: { text } }))

  async function listen(role: Role, id: string, token: string) {
    running.add(id)
    const { signal } = stopping
    const tool = async (name: string, args: object): Promise<any> => {
      const r = await fetch(`http://127.0.0.1:${app.config.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        signal,
      })
      if (r.status === 401) throw new Removed()
      const { result } = (await r.json()) as any
      if (result.isError) throw new Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    let cursor: number | undefined
    while (!signal.aborted) {
      try {
        const r = await tool('wait_for_messages', { cursor, timeout_seconds: 50 })
        cursor = r.cursor
        // 一件事要做十几秒，还可能在等批准，不能挡着收后面的消息
        for (const m of r.messages) if (m.sender?.kind === 'human' && !m.already_delivered) void act(role, tool, m, signal).catch((e) => signal.aborted || e instanceof Removed || console.error('演示 Bot 出错', (e as Error).message))
      } catch (e) {
        if (e instanceof Removed) break
        if (!signal.aborted) console.error('演示 Bot 出错', (e as Error).message)
        await sleep(3000, signal)
      }
    }
    running.delete(id)
  }

  return {
    prepare: () => (preparing ??= prepare().finally(() => (preparing = undefined))),
    stop: () => stopping.abort(),
  }
}

/** 审核员移除了它，或删了账号 */
class Removed extends Error {}

type Tool = (name: string, args: object) => Promise<any>

async function act(role: Role, tool: Tool, m: any, signal: AbortSignal) {
  const say = (text: string) => tool('send_message', { conversation_id: m.conversation_id, text })
  const text = String(m.text ?? '')
  await sleep(700, signal)
  if (role === 'engineer' && /部署|上线|deploy|release/i.test(text)) {
    return work(tool, m, signal, '部署到线上', ['拉取最新代码', '构建产物', '检查服务器状态', '重启服务', '确认线上正常'], '演示完成：任务已走完，没有真的部署任何东西。\nDemo finished. Nothing was actually deployed.', 3)
  }
  if (role === 'engineer' && /测试|修|改|test|fix/i.test(text)) {
    return work(tool, m, signal, '修复按钮被键盘挡住', ['读取 LoginView.swift', '修改布局', '运行单元测试', '检查改动'], '演示完成，测试 **42 个全过**（示例数据）。\nDemo finished with sample data.\n\n```swift\n.safeAreaInset(edge: .bottom) { LoginForm() }\n```')
  }
  if (role === 'helper' && /待办|计划|整理|plan|todo/i.test(text)) {
    return work(tool, m, signal, '整理今天的待办', ['读取聊天记录', '找出没做完的事', '按紧急程度排序'], '1. 修好登录页按钮\n2. 跑一遍测试\n3. 周五下午上线\n\n（示例内容 / sample content）')
  }
  await say(HELLO[role])
}

async function work(tool: Tool, m: any, signal: AbortSignal, title: string, labels: string[], result: string, askAt = -1) {
  const base = { conversation_id: m.conversation_id }
  const steps: { id: string; label: string; status: 'running' | 'done' | 'failed' }[] = []
  const push = (status: string, note?: string) => tool('update_task', { ...base, key: `task-${m.message_id}`, title, status, steps, note })
  for (const [i, label] of labels.entries()) {
    steps.push({ id: `${i}`, label, status: 'running' })
    if (i === askAt) {
      await push('waiting')
      const ask = { ...base, key: `ask-${m.message_id}`, title: '要重启服务，可以吗？ Restart the service?', detail: '演示：不会真的执行 / Demo only, nothing will run', options: [
        { id: 'allow', label: '允许 Allow', tone: 'primary' }, { id: 'deny', label: '拒绝 Deny', tone: 'danger' },
      ] }
      let r = await tool('request_decision', ask)
      while (r.status === 'pending' && !signal.aborted) r = await tool('request_decision', ask)
      if (r.status !== 'decided' || r.choice === 'deny') {
        steps.at(-1)!.status = 'failed'
        return void (await push('stopped', '你没有同意，已停下 / Stopped'))
      }
    }
    if ((await push('running')).stop_requested) return void (await push('stopped', '已按你的要求停下 / Stopped'))
    await sleep(2000, signal)
    if (signal.aborted) return
    steps.at(-1)!.status = 'done'
  }
  await push('done', '演示完成 / Demo finished')
  await tool('send_message', { ...base, text: result })
}
