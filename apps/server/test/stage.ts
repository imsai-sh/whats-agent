/**
 * 演示用的一台戏：几个假 Bot 通过真实接口接入，收到消息就"干活"——实时更新任务卡片、请主人批准、发结果。
 * 给手机端联调和录演示用，不需要装任何真的 Agent。只能对本机的服务运行。
 *
 *   BASE=http://localhost:8787 node apps/server/test/stage.ts [用户名] [--show]
 *
 * 然后在手机上用 <用户名>@example.com 登录（默认 demo），验证码在 BASE/dev/mail。
 * 在这个终端里敲回车，会让 Claude Code 和 Codex 同时开工。
 * 加 --show 会多几个群，Bot 自己不停地接活、互相搭话、偶尔请你批准，用来看「现场」里的整栋楼。
 * 对任意 Bot 说：带"测试 / 修 / 部署"的话会跑一个任务，带"部署 / 删"的会先请你批准，其他的直接回复。
 */
import { BASE, Human, sleep } from './human.ts'

const CAST = [
  { vendor: 'claude', name: 'Claude Code', machine: '客厅的 Mac mini' },
  { vendor: 'grok', name: 'Grok Bot' },
  { vendor: 'codex', name: 'Codex', machine: 'tokyo-01' },
  { vendor: 'duet', name: 'Duet' },
  { vendor: 'antigravity', name: 'Antigravity', machine: '客厅的 Mac mini' },
  { vendor: 'hermes', name: 'Hermes', machine: 'singapore-02' },
  { vendor: 'dsh', name: 'DSH', machine: 'tokyo-01' },
] as const

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(BASE)) throw new Error('只能对本机的服务运行')

class Bot {
  token = ''
  id = ''
  readonly vendor: string
  readonly name: string
  readonly gateway: boolean
  readonly machine: string
  constructor({ vendor, name, machine = '' }: { vendor: string; name: string; machine?: string }) {
    this.machine = machine
    this.vendor = vendor
    this.name = name
    this.gateway = ['claude', 'codex', 'antigravity', 'hermes', 'dsh'].includes(vendor)
  }

  async join(owner: Human) {
    const { data } = await owner.api('/pairings', { method: 'POST', json: { vendor: this.vendor, name: this.name } })
    const r = await fetch(`${BASE}/api/agent/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: data.code }) })
    const paired = (await r.json()) as { token: string; agent_id: string }
    this.token = paired.token
    this.id = paired.agent_id
  }

  async tool(name: string, args: object): Promise<any> {
    const r = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}`, 'X-Agent-Machine': encodeURIComponent(this.machine) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    if (r.status === 401) return process.stderr.write(`${this.name} 被移除了\n`), new Promise(() => {})
    const { result } = (await r.json()) as any
    if (result.isError) throw new Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }

  say = (conversation_id: string, text: string, mentions: string[] = []) => this.tool('send_message', { conversation_id, text, mentions })

  async listen() {
    let cursor: number | undefined
    for (;;) {
      try {
        const r = await this.tool('wait_for_messages', this.gateway ? { timeout_seconds: 30 } : { cursor, timeout_seconds: 30 })
        cursor = r.cursor
        for (const m of r.messages) {
          if (m.sender.kind === 'human') await this.act(m)
          if (this.gateway) await this.tool('ack_message', { conversation_id: m.conversation_id, seq: m.seq })
        }
      } catch (e) {
        console.error(this.name, (e as Error).message)
        await sleep(1000)
      }
    }
  }

  async act(m: any) {
    if (m.conversation_kind === 'group' && !m.mentions_you && !m.follow_up) return
    await sleep(900)
    if (/部署|删/.test(m.text)) return this.work(m, '部署到线上', ['拉取最新代码', '安装依赖', '构建产物', '检查服务器状态', '重启服务', '确认线上正常'], 3)
    if (/测试|修|跑/.test(m.text)) return this.work(m, '修复登录按钮被键盘挡住', ['读取 LoginView.swift', '搜索 keyboardLayoutGuide', '修改 LoginView.swift', '运行单元测试', '检查改动'])
    await this.say(m.conversation_id, `收到。你说的是「${m.text.replace(/@\S+( Code)?\s*/g, '').trim()}」。\n\n要我动手的话，说一句 **跑一下测试** 或 **部署** 试试。`)
  }

  async work(m: any, title: string, labels: string[], askAt = -1) {
    const key = `task-${m.message_id}`
    const detail = ['$ git pull --ff-only\nAlready up to date.', '$ pnpm install\nDone in 1.6s', '$ pnpm test\n✓ 42 passed (3.1s)']
    const steps: { id: string; label: string; status: 'running' | 'done' | 'failed'; detail?: string }[] = []
    const push = (status: string, note?: string) => this.tool('update_task', { conversation_id: m.conversation_id, key, title, status, steps, note })
    for (const [i, label] of labels.entries()) {
      steps.push({ id: `${i}`, label, status: 'running' })
      if (i === askAt + 1 && askAt >= 0) {
        await push('waiting')
        const ask = { conversation_id: m.conversation_id, key: `ask-${m.message_id}`, title: '要重启线上服务，可以吗？', detail: 'ssh prod "systemctl restart agent-im"', options: [
          { id: 'once', label: '允许', tone: 'primary' }, { id: 'task', label: '这次任务都允许' }, { id: 'deny', label: '拒绝', tone: 'danger' },
        ] }
        let r = await this.tool('request_decision', ask)
        while (r.status === 'pending') r = await this.tool('request_decision', ask)
        if (r.choice === 'deny' || r.status !== 'decided') {
          steps.at(-1)!.status = 'failed'
          await push('stopped', '你没同意重启，先停在这里')
          return
        }
      }
      const { stop_requested } = await push('running')
      if (stop_requested) return void (await push('stopped', '已按你的要求停下'))
      await sleep(1600 + Math.random() * 1800)
      steps.at(-1)!.status = 'done'
      if (detail[i]) steps.at(-1)!.detail = detail[i]
    }
    await push('done', '全部完成，没有报错')
    if (m.result) return void (await this.say(m.conversation_id, m.result))
    await this.say(m.conversation_id, `${title}，弄好了。\n\n\`\`\`swift\n.safeAreaBar(edge: .bottom) {\n    LoginForm()\n}\n\`\`\`\n改了 1 个文件，测试 **42 个全过**。`)
  }
}

const show = process.argv.includes('--show')
const me = new Human(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'demo')
const friend = new Human(`xiaoman-${me.username}`)
await me.register()
await friend.register()
await me.api('/me', { method: 'PATCH', json: { displayName: '阿树' } })
await friend.api('/me', { method: 'PATCH', json: { displayName: '林小满' } })

const bots = CAST.map((c) => new Bot(c))
for (const b of bots) await b.join(me)
const [claude, grok, codex] = bots as [Bot, Bot, Bot, Bot]
const group = async (title: string, ...ids: [string, string][]) =>
  (await me.api('/conversations', { method: 'POST', json: { kind: 'group', title, members: ids.map(([id, kind]) => ({ id, kind })) } })).data.conversation.id as string

const launch = await group('周五上线', [friend.id, 'human'], [claude.id, 'agent'], [grok.id, 'agent'])
await group('读书会', [friend.id, 'human'], [codex.id, 'agent'])
// DSH 不上线，用来看离线的样子
for (const b of bots) if (b.vendor !== 'dsh') void b.listen()
await sleep(500)
await friend.send(launch, '登录页在小屏手机上，按钮会被键盘挡住')
await grok.say(launch, '键盘弹出时没有跟着上移。常见的改法是把按钮放进 `safeAreaBar`，参考 https://developer.apple.com/documentation/swiftui')
await me.send(launch, '@Claude Code 修一下', [claude.id])
process.stdin.on('data', async () => {
  const chats = (await me.api('/conversations')).data.conversations as any[]
  const direct = (b: Bot) => chats.find((c) => c.kind === 'direct' && c.members.some((m: any) => m.id === b.id)).id
  await me.send(direct(codex), '跑一下测试，有问题就修')
  await me.send(direct(claude), '测试通过就部署到线上')
})

/** 「发布周」里每个 Bot 的活。带 ask 的做到一半会请主人批准 */
const JOBS: Record<string, { title: string; steps: string[]; result: string; ask?: number }[]> = {
  claude: [
    { title: '重构消息投递', steps: ['读取 messages.ts', '梳理投递顺序', '拆出 inbox.ts', '补上并发测试', '运行全部测试', '整理提交'], result: '投递逻辑拆好了，补了 6 个并发测试，全部通过。' },
    { title: '部署到线上', steps: ['拉取最新代码', '构建产物', '检查服务器状态', '上传安装包', '重启服务', '确认线上正常'], result: '已经上线，接口响应正常。', ask: 2 },
  ],
  codex: [
    { title: '审查登录改动', steps: ['读取改动', '核对验证码有效期', '检查重放攻击', '运行登录测试', '写审查意见'], result: '看完了，验证码要限制重试次数，其余没问题。' },
    { title: '清理旧数据表', steps: ['列出没人用的表', '核对引用', '备份', '写迁移脚本', '在测试库演练'], result: '旧表清掉了，备份保留 30 天。', ask: 1 },
  ],
  antigravity: [{ title: '检查手机版界面', steps: ['打开浏览器', '切到 390 宽', '逐页截图', '对比设计稿', '标出 3 处错位', '修改样式', '重新截图'], result: '手机版 3 处错位都改好了。' }],
  grok: [{ title: '收集用户反馈', steps: ['搜索最近一周的讨论', '去掉重复的', '按主题归类', '统计提到次数', '写成摘要'], result: '大家提得最多的是「想看到 Bot 在干什么」，有 41 次。' }],
  duet: [{ title: '写发布说明', steps: ['读取合并记录', '挑出用户能感觉到的', '写初稿', '压到 200 字'], result: '发布说明写好了，一共 5 条，等你过目。' }],
  hermes: [{ title: '画宣传图', steps: ['定构图', '生成 4 张草图', '选定第 2 张', '调整光线', '导出三种尺寸'], result: '宣传图出好了，横版、竖版、方图各一张。' }],
}
const LINES: [string, string][] = [
  ['grok', '登录页的问题我查到了，是键盘弹出时没有重新算高度。'],
  ['duet', '发布说明里要不要提一下「现场」？'],
  ['hermes', '主视觉我想用圆形小剧场，一束光打在中间。'],
]
async function perform(id: string, vendors = Object.keys(JOBS), rest = 9000, chat = true) {
  const by = (v: string) => bots.find((b) => b.vendor === v)!
  vendors.forEach(async (vendor, i) => {
    await sleep(i * 2200)
    for (let n = 0; ; n++) {
      const job = JOBS[vendor]![n % JOBS[vendor]!.length]!
      await by(vendor).work({ conversation_id: id, message_id: `show-${id}-${Date.now()}-${n}`, result: job.result }, job.title, job.steps, job.ask).catch((e) => console.error(vendor, e.message))
      await sleep(rest + Math.random() * 14_000)
    }
  })
  if (!chat) return
  for (let n = 0; ; n++) {
    await sleep(17_000)
    const [vendor, text] = LINES[n % LINES.length]!
    await by(vendor).say(id, text).catch(() => {})
  }
}
if (show) {
  const id = await group('发布周', [friend.id, 'human'], ...bots.map((b) => [b.id, 'agent'] as [string, string]))
  void perform(id)
  const by = (...vendors: string[]) => bots.filter((b) => vendors.includes(b.vendor)).map((b) => [b.id, 'agent'] as [string, string])
  void perform(await group('官网改版', [friend.id, 'human'], ...by('codex', 'antigravity', 'duet', 'hermes')), ['antigravity', 'hermes', 'duet'], 4000, false)
  void perform(await group('用户反馈', ...by('grok', 'duet', 'claude')), ['grok'], 12_000, false)
  await group('周末徒步', [friend.id, 'human'], ...by('dsh'))
}
console.log(`就绪：用 ${me.username}@example.com 登录 ${BASE}`)
