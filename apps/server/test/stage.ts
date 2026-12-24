/**
 * 演示用的一台戏：几个假 Bot 通过真实接口接入，收到消息就"干活"——实时更新任务卡片、请主人批准、发结果。
 * 给手机端联调和录演示用，不需要装任何真的 Agent。只能对本机的服务运行。
 *
 *   BASE=http://localhost:8787 node apps/server/test/stage.ts [用户名] [--show]
 *
 * 然后在手机上用 <用户名>@example.com 登录（默认 demo），验证码在 BASE/dev/mail。
 * 在这个终端里敲回车，会让 Muse 和 Dots 同时开工。
 * 加 --show 会多几个群，Bot 自己不停地接活、互相搭话、偶尔请你批准，用来看「现场」里的整栋楼。
 * 在「新版会员页」里说「@Claude Code 照设计稿改好，测完上线」，会演官网首页那一出：上线前请你批准，再由 Muse、Orca 和同事接着往下走。
 * 还会回客户、盯回信、订高铁票，要花钱或往外发东西时先请你批准。
 * 对任意 Bot 说带"测试 / 修 / 部署"的话会跑一个任务，带"部署 / 上线"的会先请你批准，其他的直接回复。
 */
import { BASE, Human, sleep, until } from './human.ts'

/** 云端的 Personal Agent 是主角，本机的来帮忙。App 推荐谁进群也按这个顺序 */
const CAST = [
  { vendor: 'muse', name: 'Muse' },
  { vendor: 'grok', name: 'Grok Bot' },
  { vendor: 'dots', name: 'Dots' },
  { vendor: 'duet', name: 'Duet' },
  { vendor: 'orca', name: 'Orca' },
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
    // Orca 要主人保存过唤醒地址才算接入。它一直在线，这个地址用不上，填一个永远打不开的
    if (this.vendor === 'orca') await owner.api(`/agents/${this.id}/orca-webhook`, { method: 'POST', json: { url: 'https://orca.invalid/wake' } })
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
    const opinion = (/主推年付/.test(text) && PRICING[this.vendor]) || (/爸妈去杭州/.test(text) && TRIP[this.vendor])
    if (m.conversation_kind === 'group' && !m.mentions_you && !m.follow_up && !opinion) return
    await sleep(900)
    if (opinion || errand) return this.work(m, (opinion || errand)!)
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
    // 同事看到了，接一句
    if (!job.then || m.conversation_kind !== 'group' || !(await this.has(m.conversation_id, job.then.who.name))) return
    await sleep(1500)
    await job.then.who.send(m.conversation_id, job.then.say, bots.filter((b) => job.then!.say.includes(`@${b.name}`)).map((b) => b.id))
  }

  private has = async (id: string, name: string) =>
    ((await me.api('/conversations')).data.conversations as any[]).some((c) => c.id === id && c.members.some((x: any) => x.name === name))
}

/** 群里的同事，名字后面带上职位，一眼看出谁是谁 */
class Colleague extends Human {
  readonly name: string
  constructor(username: string, name: string) {
    super(`${username}-${me.username}`)
    this.name = name
  }

  async join() {
    await this.register()
    await this.api('/me', { method: 'PATCH', json: { displayName: this.name } })
  }
}

const show = process.argv.includes('--show')
const me = new Human(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'demo')
const xia = new Colleague('xiaoxia', '林小夏·产品')
const ye = new Colleague('zhouye', '周野·设计')
const nuo = new Colleague('xunuo', '许诺·测试')
const chen = new Colleague('laochen', '老陈·老板')

interface Job {
  title: string
  steps: (string | [label: string, detail: string])[]
  result: string
  /** 做到第几步（从 0 数）之前先请主人批准 */
  ask?: { at: number; title: string; detail: string }
  /** 做完交给群里的谁，说什么 */
  next?: { name: string; say: string }
  /** 做完后群里哪位同事接话 */
  then?: { who: Colleague; say: string }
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
    vendor: 'claude', when: /设计稿/, title: '改好会员页并上线',
    steps: ['对照新设计稿', ['把年付放到最前面', '改了 6 个文件'], ['跑完整测试', '$ pnpm test\n✓ 42 passed (3.1s)'], '发布上线'],
    ask: { at: 3, title: '要发布到线上，可以吗？', detail: '会员页，改了 6 个文件\n42 项测试全部通过' },
    result: '上线了：**新版会员页**。\n\n- 年付放在最前面，按钮也换了\n- 42 项测试全部通过',
    next: { name: 'Muse', say: '写份上线说明，发给老陈。' },
  },
  {
    vendor: 'muse', when: /上线说明/, title: '写上线说明',
    steps: ['看这次改了什么', '写初稿'],
    result: '写好了：**新版会员页今天上线**，选年付一年省 60 元。',
    then: { who: nuo, say: '@Orca 把三种付款方式都走一遍' },
  },
  {
    vendor: 'orca', when: /付款方式/, title: '走一遍购买流程',
    steps: ['微信支付', '支付宝', '银行卡'],
    result: '微信、支付宝、银行卡 **都走通了**，没有报错。',
    then: { who: chen, say: '不错，下午的会就演示这个。' },
  },
  {
    vendor: 'duet', when: /回客户/, title: '回客户的邮件',
    steps: ['翻之前的往来邮件', ['核对去年的合同', '第 4 条：一次续两年，按九折算'], '写回信', '发出邮件'],
    ask: { at: 3, title: '要发出这封邮件，可以吗？', detail: '一次续两年，可以打九折。\n报价单在附件里，合同周五前寄出。' },
    result: '发出去了，报价单也附上了。',
    next: { name: 'Dots', say: '盯一下回信，周五还没回就提醒我们。' },
  },
  {
    vendor: 'dots', when: /回信/, title: '盯客户的回信',
    steps: ['设好周五的提醒', '每天看两次收件箱'],
    result: '记下了。一有回信就告诉你们，**周五上午 10 点** 还没回也会提醒。',
  },
  {
    vendor: 'dots', when: /高铁|车票/, title: '订出差的高铁票',
    steps: ['看你的日程', '比较车次', '留住两个靠窗座', '付款', '加进日历'],
    ask: { at: 3, title: '要付 146 元票款，可以吗？', detail: '周三 09:00 上海 → 杭州\n二等座 2 张，靠窗 · 共 ¥146' },
    result: '买好了：**周三 09:00**，2 张靠窗。行程已经加进日历。',
  },
]

/** 同一个问题，几家各说各的，才看得出对着看的好处 */
const PRICING: Record<string, Job> = {
  muse: { title: '想想用户会怎么选', steps: ['看现在的会员页', '列出用户会犹豫的地方'], pace: 1300, result: '**主推年付**，月付也别藏：\n\n- **年付** 放最前面，写明每月合 10 元\n- **月付** 放旁边，留给想先试试的人\n\n按钮只留一个，少让人犹豫。' },
  grok: { title: '看看同行怎么做', steps: ['打开三家同行的会员页', '翻用户评价'], pace: 1900, result: '三家同行都把 **年付** 放在最前面：\n\n- 都写每月合多少钱\n- 用户夸得最多的是 **随时能退**\n- 默认勾上自动续费的，差评最多' },
  dots: { title: '算一笔账', steps: ['查现在的价格', '算两种收入', '排试验计划'], pace: 1700, result: '按现在的价格算：\n\n**月付** 15 元，一年 180 元\n**年付** 120 元，省 60 元\n\n用满 **8 个月** 就回本。先给一半用户试两周，再定。' },
}

/** 「周末带爸妈去杭州玩两天」这个问题的现成答案 */
const TRIP: Record<string, Job> = {
  muse: { title: '安排杭州两日游', steps: ['查两地之间怎么走', '估算每天的步数'], pace: 1300, result: '少走路的话，**每天只排一个大景点**：\n\n- **周六** 西湖坐手划船，下午在湖边喝茶\n- **周日** 灵隐寺早点去，中午回城吃饭\n\n住湖滨一带，出门就是西湖，每天大约 6000 步。' },
  grok: { title: '看看最近去过的人怎么说', steps: ['搜索最近的游记', '查周末天气'], pace: 1900, result: '最近去过的人说得最多的三点：\n\n- 周末 **10 点前** 到灵隐寺，不用排队\n- 环湖电瓶车随叫随停，适合老人\n- 龙井村的路有坡，膝盖不好别去' },
  dots: { title: '排一张时间表', steps: ['列出景点', '排时间', '算花费'], pace: 1700, result: '按时间排好了，两个大人加爸妈约 **2400 元**：\n\n**周六** 10:00 到酒店 · 14:00 游船 · 17:30 晚饭\n**周日** 8:30 灵隐寺 · 12:00 午饭 · 15:00 返程' },
}

await me.register()
await me.api('/me', { method: 'PATCH', json: { displayName: '阿树' } })
for (const c of [xia, ye, nuo, chen]) await c.join()

const bots = CAST.map((c) => new Bot(c))
for (const b of bots) await b.join(me)
const [muse, grok, dots, duet, orca, claude, codex, hermes] = bots as [Bot, Bot, Bot, Bot, Bot, Bot, Bot, Bot]
const group = async (title: string, ...ids: [string, string][]) =>
  (await me.api('/conversations', { method: 'POST', json: { kind: 'group', title, members: ids.map(([id, kind]) => ({ id, kind })) } })).data.conversation.id as string
const direct = async (b: Bot) => ((await me.api('/conversations')).data.conversations as any[]).find((c) => c.kind === 'direct' && c.members.some((m: any) => m.id === b.id)).id as string

// 先把聊过的内容铺好，Bot 再上线，不然它们会去回这些旧消息
await hermes.say(await direct(hermes), '早上好，今天的三件事：\n\n1. 10:30 产品评审\n2. 给客户回信\n3. 15:00 演示新版会员页')
await codex.say(await direct(codex), '旧接口都删干净了，测试 **42 个全过**。')
await claude.say(await direct(claude), '重构提交好了，一共改了 6 个文件，等你有空看一眼。')
await orca.say(await direct(orca), '夜里的回归测试跑完了，全部通过。')
await duet.say(await direct(duet), '周报写好了，一共 5 条，等你过目。')
await grok.say(await direct(grok), '今天有 3 条值得看的新闻，已经按你关心的顺序排好了。')
await muse.say(await direct(muse), '双十二的海报挑好了，留了 3 张，等你定稿。')
await dots.say(await direct(dots), '下周的日程排好了，周三下午给你空了出来。')
const team = (title: string, ...who: (Bot | Colleague)[]) => group(title, ...who.map((w) => [w.id, w instanceof Bot ? 'agent' : 'human'] as [string, string]))
const issue = await team('线上问题', nuo, claude, codex)
await nuo.send(issue, '刚用 iPhone SE 试了下，登录页一弹键盘，按钮就被挡住了')
const renewal = await team('客户续约', xia, duet, grok, dots)
await xia.send(renewal, '客户问，一次续两年能不能便宜点？')
await grok.say(renewal, '查了去年的合同，**一次续两年可以打九折**。')
const launch = await team('新版会员页', claude, muse, xia, grok, ye, orca, nuo, chen)
await xia.send(launch, '老陈下午要看新版会员页，今天能上线吗？')
await grok.say(launch, '我看了三家同行，都把 **年付** 放在最前面。')
await ye.send(launch, '好，设计稿改成年付优先了。')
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
  await me.send(await direct(muse), '写份会员页的上线说明')
  await me.send(await direct(dots), '订两张周三去杭州出差的高铁票')
})

const errand = (title: string) => ERRANDS.find((e) => e.title === title)!
/** 「新品发布会」里每个 Bot 的活。带 ask 的做到一半会请主人批准 */
const JOBS: Record<string, Job[]> = {
  muse: [
    { title: '订发布会的场地', steps: ['核对大家的时间', '筛出 8 家能坐 100 人的', '看最近的评价', '付定金', '确认订单'], ask: { at: 3, title: '要付 600 元定金，可以吗？', detail: '江边会场 · 100 人，周五下午\n定金 ¥600，提前三天可退' }, result: '场地订好了，周五下午 1 点就能进场布置。' },
    { title: '做产品手册', steps: ['整理卖点', '配上截图', '画对比表', '排版', '导出图片'], result: '手册做好了，一共 6 页，手机上也看得清。' },
  ],
  grok: [{ title: '看看同行的发布会怎么开', steps: ['搜索最近的发布会', '去掉广告', '按环节归类', '挑出反响最好的', '写成摘要'], result: '反响最好的都是「先演示，再讲价格」。' }],
  dots: [
    errand('订出差的高铁票'),
    { title: '排当天的流程', steps: ['列出要讲的内容', '问每个人要多久', '留出提问时间', '排进日历', '发给大家'], result: '流程排好了，演示 20 分钟，提问留了 15 分钟。' },
  ],
  duet: [{ title: '写嘉宾邀请', steps: ['核对嘉宾名单', '写初稿', '改得更短', '加上时间和路线'], result: '邀请写好了，一共 18 位嘉宾，每封都写了称呼。' }],
  orca: [{ title: '试一遍报名流程', steps: ['填报名表', '收确认短信', '现场扫码'], result: '从报名到扫码进场都走通了。' }],
  claude: [{ title: '做报名页', steps: ['搭页面', '接上报名表', '适配手机', '运行测试', '生成预览'], result: '报名页做好了，手机上点开就能填。' }],
  codex: [{ title: '检查报名页', steps: ['查看改动', '在 3 种屏幕上打开', '检查链接'], result: '检查过了，链接都能打开。' }],
  hermes: [{ title: '盯报名人数', steps: ['读报名表', '去掉重复的', '更新名单'], result: '已经有 86 人报名，比昨天多了 31 人。' }],
}
const LINES: [string, string][] = [
  ['grok', '开场要不要直接放演示？'],
  ['duet', '嘉宾名单里要不要加上老客户？'],
  ['muse', '茶歇我想放在演示后面，方便大家提问。'],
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
  const id = await team('新品发布会', xia, ...bots)
  void perform(id)
  void perform(await team('嘉宾邀约', xia, muse, dots, duet, grok), ['grok', 'duet'], 4000, false)
  void perform(await team('活动报名页', nuo, duet, muse, codex, hermes), ['hermes', 'codex'], 12_000, false)
  await team('竞品调研', ye, bots.find((b) => b.vendor === 'dsh')!)
}
console.log(`就绪：用 ${me.username}@example.com 登录 ${BASE}`)
