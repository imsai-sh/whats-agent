/**
 * 演示用的一台戏：几个假 Bot 通过真实接口接入，收到消息就"干活"——实时更新任务卡片、请主人批准、发结果。
 * 给手机端联调和录演示用，不需要装任何真的 Agent。只能对本机的服务运行。
 *
 *   BASE=http://localhost:8787 node apps/server/test/stage.ts [用户名] [--show]
 *
 * 然后在手机上用 <用户名>@example.com 登录（默认 demo），验证码在 BASE/dev/mail。
 * 在这个终端里敲回车，会让 Muse 和 Dots 同时开工。
 * 加 --show 会多几个群，Bot 自己不停地接活、互相搭话、偶尔请你批准，用来看「现场」里的整栋楼。
 * 云端的 Bot 会办事：订包间、写邀请、回房东、盯回信、订高铁票，要花钱或往外发东西时先请你批准。
 * 对任意 Bot 说带"测试 / 修 / 部署"的话会跑一个任务，带"部署 / 上线"的会先请你批准，其他的直接回复。
 */
import { BASE, Human, sleep, until } from './human.ts'

/** 云端的 Personal Agent 是主角，本机的来帮忙。App 推荐谁进群也按这个顺序 */
const CAST = [
  { vendor: 'muse', name: 'Muse' },
  { vendor: 'grok', name: 'Grok Bot' },
  { vendor: 'dots', name: 'Dots' },
  { vendor: 'duet', name: 'Duet' },
  { vendor: 'claude', name: 'Claude Code', machine: '客厅的 Mac mini' },
  { vendor: 'codex', name: 'Codex', machine: 'tokyo-01' },
  { vendor: 'hermes', name: 'Hermes', machine: 'singapore-02' },
  { vendor: 'dsh', name: 'DeepSeek Harness', machine: 'tokyo-01' },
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
    const wakeEmail = this.vendor === 'muse' ? `muse-${owner.username}@example.com` : undefined
    const { data } = await owner.api('/pairings', { method: 'POST', json: { vendor: this.vendor, name: this.name, wakeEmail } })
    const r = await fetch(`${BASE}/api/agent/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: data.code }) })
    const paired = (await r.json()) as { token: string; agent_id: string }
    this.token = paired.token
    this.id = paired.agent_id
    if (!wakeEmail) return
    // 靠邮件唤醒的，验证过邮箱才算接入
    const code = await until(async () => {
      const { mail } = (await (await fetch(`${BASE}/dev/mail`)).json()) as any
      return mail.findLast((m: any) => m.to === wakeEmail)?.text.match(/验证码：([A-Z0-9-]+)/)?.[1] as string | undefined
    }, '唤醒邮箱的验证码')
    await this.tool('confirm_wake_email', { code })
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
    const errand = ERRANDS.find((e) => e.vendor === this.vendor && e.when.test(text))
    if (m.sender.kind === 'agent') {
      const job = errand ?? (/检查|复查/.test(text) ? PLAYBOOK.review : undefined)
      return m.mentions_you && job ? this.work(m, job) : undefined
    }
    const trip = /杭州/.test(text) && TRIP[this.vendor]
    if (m.conversation_kind === 'group' && !m.mentions_you && !m.follow_up && !trip) return
    await sleep(900)
    if (trip || errand) return this.work(m, (trip || errand)!)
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
    // 下一棒也在群里，就交给它
    const next = job.next && m.conversation_kind === 'group' && (await this.has(m.conversation_id, job.next.name)) ? `\n\n@${job.next.name} ${job.next.say}` : ''
    await this.tool('send_message', { conversation_id: m.conversation_id, text: job.result + next, task: { key, steps } })
  }

  private has = async (id: string, name: string) =>
    ((await me.api('/conversations')).data.conversations as any[]).some((c) => c.id === id && c.members.some((x: any) => x.name === name))
}

interface Job {
  title: string
  steps: (string | [label: string, detail: string])[]
  result: string
  /** 做到第几步（从 0 数）之前先请主人批准 */
  ask?: { at: number; title: string; detail: string }
  /** 做完交给群里的谁，说什么 */
  next?: { name: string; say: string }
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
const REVIEW = { name: 'Codex', say: '帮我检查一下这处改动。' }
const DEPLOY = { title: '要部署到线上，可以吗？', detail: 'git push && ./deploy.sh production' }

const PLAYBOOK: Record<string, Job> = {
  fix: { title: '修复登录按钮被键盘挡住', steps: FIX_STEPS, result: FIXED, next: REVIEW },
  ship: { title: '修好登录按钮并上线', steps: [...FIX_STEPS, '部署到线上', '确认线上正常'], ask: { at: 4, ...DEPLOY }, result: `${FIXED}\n已经部署，线上正常。`, next: REVIEW },
  deploy: { title: '部署到线上', steps: ['拉取最新代码', ['运行测试', '✓ 42 passed (3.1s)'], '构建产物', '部署到线上', '确认线上正常'], ask: { at: 3, ...DEPLOY }, result: '已经上线，接口响应正常，平均 **38 ms**。' },
  review: { title: '检查登录页的改动', steps: ['查看改动', '在 3 种屏幕上试键盘', '运行登录测试'], result: '检查过了，**没问题**。\n\n- iPhone SE、17、17 Pro Max 上按钮都露得出来\n- 键盘收起后位置能复原\n- 登录测试 8 个全过' },
}

/** 云端 Agent 会办的事。谁、听到什么、怎么做 */
const ERRANDS: (Job & { vendor: string; when: RegExp })[] = [
  {
    vendor: 'muse', when: /包间|吃饭|订位/, title: '订周六的包间',
    steps: ['核对大家的时间', ['找有包间的餐厅', '离地铁口 500 米内，找到 12 家'], '看最近的评价', '付定金', '确认订位'],
    ask: { at: 3, title: '要付 200 元定金，可以吗？', detail: '周六 18:00 · 6 人包间\n定金 ¥200，提前一天可退' },
    result: '订好了：**周六 18:00，6 人包间**。\n\n- 最里面的一间，安静\n- 出地铁口走 3 分钟，不用爬楼\n- 定金 200 元，提前一天可退',
    next: { name: 'Duet', say: '写张邀请，发给爸妈。' },
  },
  {
    vendor: 'duet', when: /邀请/, title: '给爸妈写邀请',
    steps: ['看看平时怎么称呼', '写初稿', '加上时间和路线'],
    result: '写好了，你们看看：\n\n**爸、妈，三十周年快乐！**\n周六晚上六点，我们订好了位子，出地铁口有人接。这顿我们请。',
  },
  {
    vendor: 'duet', when: /房东|押金/, title: '回房东的邮件',
    steps: [['翻租房合同', '第 7 条：正常使用的痕迹，不扣押金'], '对照入住时的照片', '写回信', '发出邮件'],
    ask: { at: 3, title: '要发出这封邮件，可以吗？', detail: '合同第 7 条写明，正常使用的痕迹不扣押金。\n附上入住时的照片，请全额退还。' },
    result: '发出去了，合同第 7 条和入住照片都附上了。',
    next: { name: 'Dots', say: '盯一下回信，周五还没回就提醒我们。' },
  },
  {
    vendor: 'dots', when: /回信/, title: '盯房东的回信',
    steps: ['设好周五的提醒', '每天看两次收件箱'],
    result: '记下了。一有回信就告诉你们，**周五上午 10 点** 还没回也会提醒。',
  },
  {
    vendor: 'dots', when: /高铁|车票/, title: '订周六的高铁票',
    steps: ['看你的日程', '比较车次', '留住两个靠窗座', '付款', '加进日历'],
    ask: { at: 3, title: '要付 146 元票款，可以吗？', detail: '周六 09:00 上海 → 杭州\n二等座 2 张，靠窗 · 共 ¥146' },
    result: '买好了：**周六 09:00**，2 张靠窗。行程已经加进日历。',
  },
]

/** 首页「几家一起答」的示例问题：每家答得不一样，才看得出对着看的好处 */
const TRIP: Record<string, Job> = {
  muse: { title: '安排杭州两日游', steps: ['查两地之间怎么走', '估算每天的步数'], pace: 1300, result: '少走路的话，**每天只排一个大景点**：\n\n- **周六** 西湖坐手划船，下午在湖边喝茶\n- **周日** 灵隐寺早点去，中午回城吃饭\n\n住湖滨一带，出门就是西湖，每天大约 6000 步。' },
  grok: { title: '看看最近去过的人怎么说', steps: ['搜索最近的游记', '查周末天气'], pace: 1900, result: '最近去过的人说得最多的三点：\n\n- 周末 **10 点前** 到灵隐寺，不用排队\n- 环湖电瓶车随叫随停，适合老人\n- 龙井村的路有坡，膝盖不好别去' },
  dots: { title: '排一张时间表', steps: ['列出景点', '排时间', '算花费'], pace: 1700, result: '按时间排好了，两个大人加爸妈约 **2400 元**：\n\n**周六** 10:00 到酒店 · 14:00 游船 · 17:30 晚饭\n**周日** 8:30 灵隐寺 · 12:00 午饭 · 15:00 返程' },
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
const [muse, grok, dots, duet, claude, codex, hermes] = bots as [Bot, Bot, Bot, Bot, Bot, Bot, Bot]
const group = async (title: string, ...ids: [string, string][]) =>
  (await me.api('/conversations', { method: 'POST', json: { kind: 'group', title, members: ids.map(([id, kind]) => ({ id, kind })) } })).data.conversation.id as string
const direct = async (b: Bot) => ((await me.api('/conversations')).data.conversations as any[]).find((c) => c.kind === 'direct' && c.members.some((m: any) => m.id === b.id)).id as string

// 先把聊过的内容铺好，Bot 再上线，不然它们会去回这些旧消息
await hermes.say(await direct(hermes), '早上好，今天的三件事：\n\n1. 10:30 产品评审\n2. 给房东回信\n3. 晚上 7 点接爸妈')
await codex.say(await direct(codex), '旧接口都删干净了，测试 **42 个全过**。')
await claude.say(await direct(claude), '重构提交好了，一共改了 6 个文件，等你有空看一眼。')
await duet.say(await direct(duet), '周报写好了，一共 5 条，等你过目。')
await grok.say(await direct(grok), '今天有 3 条值得看的新闻，已经按你关心的顺序排好了。')
await muse.say(await direct(muse), '上周的照片挑好了，留了 24 张，做成了一本相册。')
await dots.say(await direct(dots), '下周的日程排好了，周三下午给你空了出来。')
const withFriend = (title: string, ...who: Bot[]) => group(title, [friend.id, 'human'], ...who.map((b) => [b.id, 'agent'] as [string, string]))
const launch = await withFriend('周五上线', claude, codex)
await friend.send(launch, '刚用 iPhone SE 试了下，登录页一弹键盘，按钮就被挡住了')
const move = await withFriend('搬家', duet, grok, dots)
await friend.send(move, '房东说押金要扣 800，因为墙上有几个钉孔')
await grok.say(move, '查了下，多数人遇到这种情况，**先看合同怎么写**，再附上入住时的照片。')
const dinner = await withFriend('爸妈三十周年', muse, duet, grok)
await friend.send(dinner, '周六是爸妈结婚三十周年，一起吃顿饭吧')
await grok.say(dinner, '周六下午有小雨，最好选 **地铁口附近** 的，爸妈少走点路。')
await sleep(300)
// 这些旧消息算看过、处理过了
for (const c of (await me.api('/conversations')).data.conversations as any[]) {
  await me.api(`/conversations/${c.id}/read`, { method: 'POST', json: { seq: c.lastSeq } })
}
for (const b of bots) if (b.vendor !== 'dsh') await b.skip()
// DeepSeek Harness 不上线，用来看离线的样子
for (const b of bots) if (b.vendor !== 'dsh') void b.listen()
await sleep(500)
process.stdin.on('data', async () => {
  await me.send(await direct(muse), '订个周六的包间')
  await me.send(await direct(dots), '订两张周六去杭州的高铁票')
})

const errand = (title: string) => ERRANDS.find((e) => e.title === title)!
/** 「全家出游」里每个 Bot 的活。带 ask 的做到一半会请主人批准 */
const JOBS: Record<string, Job[]> = {
  muse: [
    { title: '订海边的民宿', steps: ['核对大家的时间', '筛出 8 家能住 6 人的', '看最近的评价', '付定金', '确认入住时间'], ask: { at: 3, title: '要付 600 元定金，可以吗？', detail: '海边民宿 · 3 间房，住 2 晚\n定金 ¥600，提前三天可退' }, result: '民宿订好了，3 间都看得到海。' },
    { title: '做出游手册', steps: ['整理行程', '配上照片', '画路线图', '排版', '导出图片'], result: '手册做好了，一共 6 页，长辈也看得清。' },
  ],
  grok: [{ title: '看看最近去过的人怎么说', steps: ['搜索最近一周的游记', '去掉广告', '按地点归类', '挑出要避开的', '写成摘要'], result: '大家说得最多的是「早上 9 点前去海边，人少」。' }],
  dots: [
    errand('订周六的高铁票'),
    { title: '排每天的时间表', steps: ['列出想去的地方', '查开放时间', '算路上要多久', '排进日历', '发给大家'], result: '三天的时间表排好了，每天下午都留了午睡。' },
  ],
  duet: [{ title: '写出行清单', steps: ['问大家要带什么', '去掉重复的', '分成大人和小孩', '压到一页'], result: '出行清单写好了，一共 18 样，晕车药放在第一条。' }],
  claude: [{ title: '做行程网页', steps: ['搭页面', '接上地图', '适配手机', '运行测试', '生成预览'], result: '行程网页做好了，手机上点开就能看。' }],
  codex: [{ title: '检查行程网页', steps: ['查看改动', '在 3 种屏幕上打开', '检查链接'], result: '检查过了，链接都能打开。' }],
  hermes: [{ title: '盯天气', steps: ['查未来三天的预报', '对照行程', '标出要带伞的时段'], result: '周日下午有阵雨，室内的安排放在那会儿。' }],
}
const LINES: [string, string][] = [
  ['grok', '周日下午有雨，海边的安排要不要提前到上午？'],
  ['duet', '清单里要不要加上给奶奶的折叠凳？'],
  ['muse', '晚饭我想订能看日落的位子。'],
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
  const id = await withFriend('全家出游', ...bots)
  void perform(id)
  void perform(await withFriend('毕业旅行', muse, dots, duet, grok), ['grok', 'duet'], 4000, false)
  void perform(await withFriend('新品发布', duet, muse, codex, hermes), ['hermes', 'codex'], 12_000, false)
  await withFriend('周末徒步', bots.find((b) => b.vendor === 'dsh')!)
}
console.log(`就绪：用 ${me.username}@example.com 登录 ${BASE}`)
