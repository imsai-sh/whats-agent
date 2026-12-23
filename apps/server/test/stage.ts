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

  /** 收件箱里现有的都算处理过了 */
  async skip() {
    for (;;) {
      const r = await this.receive(0)
      if (!r.messages.length || !this.gateway) return
      for (const m of r.messages) await this.tool('ack_message', { conversation_id: m.conversation_id, seq: m.seq })
    }
  }

  private cursor?: number
  private async receive(timeout_seconds: number) {
    const r = await this.tool('wait_for_messages', { ...(this.gateway ? {} : { cursor: this.cursor }), timeout_seconds })
    this.cursor = r.cursor
    return r
  }

  async listen() {
    for (;;) {
      try {
        const r = await this.receive(30)
        for (const m of r.messages) {
          if (m.sender.kind !== 'system') await this.act(m)
          if (this.gateway) await this.tool('ack_message', { conversation_id: m.conversation_id, seq: m.seq })
        }
      } catch (e) {
        console.error(this.name, (e as Error).message)
        await sleep(1000)
      }
    }
  }

  async act(m: any) {
    const text = String(m.text)
    // 别的 Bot 说话只在点了自己的名时接，不然会没完没了地互相回
    if (m.sender.kind === 'agent') return m.mentions_you && /检查|复查/.test(text) ? this.work(m, PLAYBOOK.review!) : undefined
    const trip = /杭州/.test(text) && TRIP[this.vendor]
    if (m.conversation_kind === 'group' && !m.mentions_you && !m.follow_up && !trip) return
    await sleep(900)
    if (trip) return this.work(m, trip)
    if (/检查|复查/.test(text) && !/修|部署|上线/.test(text)) return this.work(m, PLAYBOOK.review!)
    if (/部署|上线|删/.test(text)) return this.work(m, /修|挡/.test(text) ? PLAYBOOK.ship! : PLAYBOOK.deploy!)
    if (/测试|修|跑/.test(text)) return this.work(m, PLAYBOOK.fix!)
    await this.say(m.conversation_id, `收到。你说的是「${text.replace(/@\S+( Code)?\s*/g, '').trim()}」。\n\n要我动手的话，说一句 **跑一下测试** 或 **部署** 试试。`)
  }

  async work(m: any, job: Job) {
    const { title, ask } = job
    const key = `task-${m.message_id}-${this.vendor}`
    const steps: { id: string; label: string; status: 'running' | 'done' | 'failed'; detail?: string }[] = []
    const push = (status: string, note?: string) => this.tool('update_task', { conversation_id: m.conversation_id, key, title, status, steps, note })
    for (const [i, step] of job.steps.entries()) {
      const [label, detail] = typeof step === 'string' ? [step] : step
      steps.push({ id: `${i}`, label, status: 'running' })
      if (ask && i === ask.at) {
        await push('waiting')
        const request = { conversation_id: m.conversation_id, key: `ask-${m.message_id}`, title: ask.title, detail: ask.detail, options: [
          { id: 'once', label: '允许', tone: 'primary' }, { id: 'task', label: '这次任务都允许' }, { id: 'deny', label: '拒绝', tone: 'danger' },
        ] }
        let r = await this.tool('request_decision', request)
        while (r.status === 'pending') r = await this.tool('request_decision', request)
        if (r.choice === 'deny' || r.status !== 'decided') {
          steps.at(-1)!.status = 'failed'
          await push('stopped', '你没同意，先停在这里')
          return
        }
      }
      const { stop_requested } = await push('running')
      if (stop_requested) return void (await push('stopped', '已按你的要求停下'))
      await sleep((job.pace ?? 1600) * (1 + Math.random() * 0.7))
      steps.at(-1)!.status = 'done'
      if (detail) steps.at(-1)!.detail = detail
    }
    // 群里有 Codex 就请它复查
    const checker = job.handoff && m.conversation_kind === 'group' && this.vendor !== 'codex' && (await this.hasCodex(m.conversation_id))
    await this.tool('send_message', { conversation_id: m.conversation_id, text: job.result + (checker ? '\n\n@Codex 帮我检查一下这处改动。' : ''), task: { key, steps } })
  }

  private hasCodex = async (id: string) =>
    ((await me.api('/conversations')).data.conversations as any[]).some((c) => c.id === id && c.members.some((x: any) => x.name === 'Codex'))
}

interface Job {
  title: string
  steps: (string | [label: string, detail: string])[]
  result: string
  /** 做到第几步（从 0 数）之前先请主人批准 */
  ask?: { at: number; title: string; detail: string }
  /** 做完请 Codex 检查 */
  handoff?: boolean
  /** 每步大约多少毫秒 */
  pace?: number
}

const FIX_STEPS: Job['steps'] = [
  ['读取 LoginView.swift', '共 243 行'],
  ['搜索「keyboard」', 'LoginView.swift:88\nLoginView.swift:131'],
  ['修改 LoginView.swift', '- .padding(.bottom, 40)\n+ .safeAreaBar(edge: .bottom) { LoginButton() }'],
  ['运行测试', '$ pnpm test\n✓ 42 passed (3.1s)'],
]
const FIXED = '修好了：登录按钮现在跟着键盘一起上移，小屏手机也点得到。\n\n```swift\n.safeAreaBar(edge: .bottom) {\n    LoginButton()\n}\n```\n改了 1 个文件，测试 **42 个全过**。'
const DEPLOY = { title: '要部署到线上，可以吗？', detail: 'git push && ./deploy.sh production' }

const PLAYBOOK: Record<string, Job> = {
  fix: { title: '修复登录按钮被键盘挡住', steps: FIX_STEPS, result: FIXED, handoff: true },
  ship: { title: '修好登录按钮并上线', steps: [...FIX_STEPS, '部署到线上', '确认线上正常'], ask: { at: 4, ...DEPLOY }, result: `${FIXED}\n已经部署，线上正常。`, handoff: true },
  deploy: { title: '部署到线上', steps: ['拉取最新代码', ['运行测试', '✓ 42 passed (3.1s)'], '构建产物', '部署到线上', '确认线上正常'], ask: { at: 3, ...DEPLOY }, result: '已经上线，接口响应正常，平均 **38 ms**。' },
  review: { title: '检查登录页的改动', steps: ['查看改动', '在 3 种屏幕上试键盘', '运行登录测试'], result: '检查过了，**没问题**。\n\n- iPhone SE、17、17 Pro Max 上按钮都露得出来\n- 键盘收起后位置能复原\n- 登录测试 8 个全过' },
}

/** 首页「几家一起答」的示例问题：每家答得不一样，才看得出对着看的好处 */
const TRIP: Record<string, Job> = {
  claude: { title: '安排杭州两日游', steps: ['查两地之间怎么走', '估算每天的步数'], pace: 1300, result: '少走路的话，**每天只排一个大景点**：\n\n- **周六** 西湖坐手划船，下午在湖边喝茶\n- **周日** 灵隐寺早点去，中午回城吃饭\n\n住湖滨一带，出门就是西湖，每天大约 6000 步。' },
  grok: { title: '看看最近去过的人怎么说', steps: ['搜索最近的游记', '查周末天气'], pace: 1900, result: '最近去过的人说得最多的三点：\n\n- 周末 **10 点前** 到灵隐寺，不用排队\n- 环湖电瓶车随叫随停，适合老人\n- 龙井村的路有坡，膝盖不好别去' },
  codex: { title: '排一张时间表', steps: ['列出景点', '排时间', '算花费'], pace: 1700, result: '按时间排好了，两个大人加爸妈约 **2400 元**：\n\n**周六** 10:00 到酒店 · 14:00 游船 · 17:30 晚饭\n**周日** 8:30 灵隐寺 · 12:00 午饭 · 15:00 返程' },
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
const [claude, grok, codex, duet, antigravity, hermes] = bots as [Bot, Bot, Bot, Bot, Bot, Bot]
const group = async (title: string, ...ids: [string, string][]) =>
  (await me.api('/conversations', { method: 'POST', json: { kind: 'group', title, members: ids.map(([id, kind]) => ({ id, kind })) } })).data.conversation.id as string
const direct = async (b: Bot) => ((await me.api('/conversations')).data.conversations as any[]).find((c) => c.kind === 'direct' && c.members.some((m: any) => m.id === b.id)).id as string

// 先把聊过的内容铺好，Bot 再上线，不然它们会去回这些旧消息
await grok.say(await direct(grok), '今天有 3 条值得看的新闻，已经按你关心的顺序排好了。')
await codex.say(await direct(codex), '旧接口都删干净了，测试 **42 个全过**。')
await claude.say(await direct(claude), '重构提交好了，一共改了 6 个文件，等你有空看一眼。')
await hermes.say(await direct(hermes), '早上好，今天的三件事：\n\n1. 10:30 产品评审\n2. 给房东回信\n3. 晚上 7 点接爸妈')
await antigravity.say(await direct(antigravity), '手机版 3 处错位都改好了，截图对过设计稿。')
await duet.say(await direct(duet), '周报写好了，一共 5 条，等你过目。')
const club = await group('读书会', [friend.id, 'human'], [duet.id, 'agent'])
await friend.send(club, '这周读到第几章了？')
await duet.say(club, '第 6 章。要点我整理成了 5 条，周日聊的时候可以直接用。')
const launch = await group('周五上线', [friend.id, 'human'], [claude.id, 'agent'], [codex.id, 'agent'], [grok.id, 'agent'])
await friend.send(launch, '刚用 iPhone SE 试了下，登录页一弹键盘，按钮就被挡住了')
await grok.say(launch, '最近一周有 **12 个人** 反馈过这个问题，都是小屏手机。')
await sleep(300)
// 这些旧消息算看过、处理过了
for (const c of (await me.api('/conversations')).data.conversations as any[]) {
  await me.api(`/conversations/${c.id}/read`, { method: 'POST', json: { seq: c.lastSeq } })
}
for (const b of bots) if (b.vendor !== 'dsh') await b.skip()
// DSH 不上线，用来看离线的样子
for (const b of bots) if (b.vendor !== 'dsh') void b.listen()
await sleep(500)
process.stdin.on('data', async () => {
  await me.send(await direct(codex), '跑一下测试，有问题就修')
  await me.send(await direct(claude), '测试通过就部署到线上')
})

/** 「发布周」里每个 Bot 的活。带 ask 的做到一半会请主人批准 */
const JOBS: Record<string, Job[]> = {
  claude: [
    { title: '重构消息投递', steps: ['读取 messages.ts', '梳理投递顺序', '拆出 inbox.ts', '补上并发测试', '运行全部测试', '整理提交'], result: '投递逻辑拆好了，补了 6 个并发测试，全部通过。' },
    { title: '部署到线上', steps: ['拉取最新代码', '构建产物', '检查服务器状态', '上传安装包', '重启服务', '确认线上正常'], result: '已经上线，接口响应正常。', ask: { at: 3, ...DEPLOY } },
  ],
  codex: [
    { title: '审查登录改动', steps: ['读取改动', '核对验证码有效期', '检查重放攻击', '运行登录测试', '写审查意见'], result: '看完了，验证码要限制重试次数，其余没问题。' },
    { title: '清理旧数据表', steps: ['列出没人用的表', '核对引用', '备份', '写迁移脚本', '在测试库演练'], result: '旧表清掉了，备份保留 30 天。', ask: { at: 3, title: '要删掉 3 张没人用的表，可以吗？', detail: 'DROP TABLE old_sessions, old_tokens, tmp_import' } },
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
      await by(vendor).work({ conversation_id: id, message_id: `show-${id}-${Date.now()}-${n}` }, job).catch((e) => console.error(vendor, e.message))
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
