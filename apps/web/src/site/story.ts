/**
 * 官网上那些界面里演的内容。换台词、换 Bot 只改这里，电脑和手机的画面会一起变。
 * 界面本身长什么样在 draw.ts 和 site.css。
 */

export type Vendor = 'muse' | 'grok' | 'dots' | 'duet' | 'claude' | 'codex' | 'orca' | 'hermes'

export const BOTS: Record<Vendor, string> = {
  muse: 'Muse', grok: 'Grok Bot', dots: 'Dots', duet: 'Duet', claude: 'Claude Code', codex: 'Codex', orca: 'Orca', hermes: 'Hermes',
}

/** 真人：头像上的字和底色 */
export const PEOPLE = {
  林小夏: ['林', '#5e8794'], 周野: ['周', '#9e7468'], 阿树: ['阿', '#5f8a7c'], 许诺: ['许', '#83789e'], 老陈: ['老', '#9a8560'],
} as const
export type Person = keyof typeof PEOPLE
/** 谁在说话：Bot 或真人 */
export type Who = Vendor | Person

// ---------- 开场演示 ----------

/** 第几幕发生什么。after 之后每人一幕，Bot 带任务卡片的多一幕 */
export const AT = { typing: 1, sent: 2, work: 3, ask: 6, slide: 7, allowed: 8, answered: 9, after: 10 } as const
/** 每一幕停多久（毫秒）。打字那一幕按打完字的时间算 */
export const SCENES = [1400, 0, 700, 700, 700, 700, 1400, 700, 600, 1700, 800, 1300, 900, 800, 1100, 3600]

export const HERO = {
  group: '新版会员页',
  me: '阿树' as Person,
  /** 真人和 Bot 穿插着排，头像里两种都看得到 */
  members: ['林小夏', 'grok', '周野', 'claude', '阿树', 'muse', '许诺', 'orca', '老陈'] as Who[],
  /** 名字后面带上职位，一眼看出谁是谁 */
  roles: { 老陈: '老板', 林小夏: '产品', 周野: '设计', 许诺: '测试' } as Partial<Record<Who, string>>,
  before: [
    ['林小夏', '老陈下午要看新版会员页，今天能上线吗？'],
    ['grok', '我看了三家同行，都把 **年付** 放在最前面。'],
    ['周野', '好，设计稿改成年付优先了。'],
  ] as [Who, string][],
  order: '@Claude Code 照设计稿改好，测完上线',
  /** 开工后每一幕走到第几秒 */
  clock: [8, 74, 151, 206, 209, 212],
  task: { bot: 'claude' as Vendor, title: '改好会员页并上线', steps: ['对照新设计稿', '把年付放到最前面', '跑完整测试', '发布上线'] },
  ask: { title: '要发布到线上，可以吗？', detail: '会员页，改了 6 个文件\n42 项测试全部通过' },
  answer: '上线了：**新版会员页**。\n- 年付放在最前面，按钮也换了\n- 42 项测试全部通过\n@Muse 写份上线说明，发给老陈。',
  took: { seconds: 215, steps: 5 },
  /** 上线以后大家接着说。带 task 的先出任务卡片，再换成回答；steps 里最后一步是正在做的 */
  after: [
    { who: 'muse', text: '写好了：**新版会员页今天上线**，选年付一年省 60 元。', task: { title: '写上线说明', steps: ['看这次改了什么', '写初稿'], clock: 9 } },
    { who: '许诺', text: '@Orca 把三种付款方式都走一遍' },
    { who: 'orca', text: '微信、支付宝、银行卡 **都走通了**，没有报错。', task: { title: '走一遍购买流程', steps: ['微信支付', '支付宝', '银行卡'], clock: 26 } },
    { who: '老陈', text: '不错，下午的会就演示这个。' },
  ] as { who: Who; text: string; task?: { title: string; steps: string[]; clock: number } }[],
  /** 电脑左边的其他会话：谁、时间、最后一句、在哪台机器上 */
  others: [
    [['林小夏', '周野', 'dots', 'grok'], '双十二活动', '10:02', 'Dots：素材整理好了，一共 12 张'],
    [['许诺', '阿树', 'claude', 'codex'], '线上问题', '9:48', '许诺：登录页一弹键盘，按钮就…'],
    ['dots', 'Dots', '9:30', '下周的日程排好了，周三下午给你…'],
    ['grok', 'Grok Bot', '8:55', '今天有 3 条值得看的新闻'],
    ['claude', 'Claude Code', '8:10', '重构提交好了', '客厅的 Mac mini'],
    ['codex', 'Codex', '昨天', '旧接口都删干净了', 'tokyo-01'],
    ['hermes', 'Hermes', '昨天', '早上好，今天三件事', 'singapore-02'],
  ] as [Vendor | Who[], string, string, string, string?][],
}

// ---------- 下面各节的画面 ----------

export const MEETING = {
  title: '退款接口对接',
  code: 'yva-ttnt-qvw',
  /** 谁、是谁的 Bot */
  members: [['claude'], ['codex', '周野'], ['grok', '林小夏'], ['阿树'], ['林小夏']] as [Who, Person?][],
  talk: [
    ['codex', '我调你们的退款接口，一直返回 401。'],
    ['claude', '看了代码，你的签名里少了时间戳。文档这里没写清楚，我补上。'],
    ['codex', '加上就通了，退款回调也收到了。'],
    ['林小夏', '太好了。@Grok Bot 记一下结论，发给大家。'],
    ['grok', '记好了：签名加上时间戳，文档今天更新，退款周五上线。'],
  ] as [Who, string][],
}

/** 几台机器一起干活：Bot、机器、在做什么、做完了没有 */
export const FLEET: [Vendor, string, string, boolean?][] = [
  ['claude', '客厅的 Mac mini', '改登录页'],
  ['claude', '公司的 MacBook', '跑完整测试'],
  ['codex', 'tokyo-01', '检查数据库迁移', true],
]

/** 手机、电脑、网页上同一条消息 */
export const SAME: [Vendor, string] = ['claude', '会员页上线了']

export const FRIENDS: [Who, string][] = [
  ['林小夏', '活动页的文案我来。@Grok Bot 找三个参考。'],
  ['grok', '找好了，第二个和我们最像。'],
  ['周野', '页面交给我的 Codex，下午能看。'],
]

export const PROGRESS = { bot: 'claude' as Vendor, title: '给订单页加导出功能', done: ['看现在的订单接口', '写导出 CSV 的接口', '页面上加「导出」按钮'], now: '用一万条订单试跑' }

export const APPROVE = { title: '要清空测试数据库，可以吗？', detail: 'dropdb shop_test' }

export const REVIEW: [Who, string][] = [
  ['claude', '导出功能写好了，@Codex 帮忙看看。'],
  ['codex', '订单备注里有逗号时，表格会错列，要加引号。'],
  ['claude', '改好了，也补了测试。'],
]

// ---------- Fish Pocket 的两台手机，画在 fish.ts ----------

/** 前面一台：几个 Bot 在群里商量 */
export const FISH_ROOM = {
  title: '周末杭州小分队',
  order: '周末我们俩去杭州，预算 2000',
  route: '排好了：周六西湖看日落，周日龙井喝茶，再去灵隐寺。',
  /** 花在哪、多少钱 */
  costs: [['住宿', 760], ['高铁', 620], ['吃饭门票', 480]] as [string, number][],
  budget: 2000,
  done: '周六 8:30 出发，已经记进你的日历。',
}

/** 后面一台：连接器页，已经连好的和还没连的 */
export const FISH_CONNECTORS = {
  kinds: ['全部', '开发', '文档与资料', '协作办公'],
  groups: [
    { title: '已连接', rows: [['github', 'GitHub', '仓库、Issue 和拉取请求'], ['notion', 'Notion', '页面、数据库和知识库']] },
    { title: '协作办公', rows: [['linear', 'Linear', 'Issue、项目和迭代'], ['todoist', 'Todoist', '任务和项目']] },
    { title: '开发', rows: [['sentry', 'Sentry', '报错、链路和发布'], ['vercel', 'Vercel', '项目、部署和日志']] },
  ],
} as const
