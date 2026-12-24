/**
 * 官网上那些界面里演的内容。换台词、换 Bot 只改这里，电脑和手机的画面会一起变。
 * 界面本身长什么样在 draw.ts 和 site.css。
 */

export type Vendor = 'muse' | 'grok' | 'dots' | 'duet' | 'claude' | 'codex' | 'hermes'

export const BOTS: Record<Vendor, string> = {
  muse: 'Muse', grok: 'Grok Bot', dots: 'Dots', duet: 'Duet', claude: 'Claude Code', codex: 'Codex', hermes: 'Hermes',
}

/** 真人：头像上的字和底色 */
export const PEOPLE = { 林小夏: ['林', '#5e8794'], 周野: ['周', '#9e7468'], 阿树: ['阿', '#5f8a7c'] } as const
export type Person = keyof typeof PEOPLE
/** 谁在说话：Bot 或真人 */
export type Who = Vendor | Person

// ---------- 开场演示 ----------

/** 第几幕发生什么 */
export const AT = { typing: 1, sent: 2, work: 3, ask: 6, slide: 7, allowed: 8, booked: 9, invite: 10, done: 12 } as const
/** 每一幕停多久（毫秒）。打字那一幕按打完字的时间算 */
export const SCENES = [1500, 0, 1300, 1500, 1500, 1600, 2700, 900, 1400, 3200, 1500, 1700, 6500]

export const HERO = {
  group: '爸妈三十周年',
  me: '阿树' as Person,
  people: ['阿树', '林小夏'] as Person[],
  bots: ['muse', 'duet', 'grok'] as Vendor[],
  before: [
    ['林小夏', '周六是爸妈结婚三十周年，一起吃顿饭吧'],
    ['grok', '周六下午有小雨，最好选 **地铁口附近** 的，爸妈少走点路。'],
  ] as [Who, string][],
  order: '@Muse 订个安静的包间，订好跟大家说',
  /** 开工后每一幕走到第几秒 */
  clock: [2, 4, 6, 9, 10, 11],
  task: { bot: 'muse' as Vendor, title: '订周六的包间', steps: ['核对大家的时间', '找有包间的餐厅', '看最近的评价', '付定金'] },
  ask: { title: '要付 200 元定金，可以吗？', detail: '周六 18:00 · 6 人包间\n定金 ¥200，提前一天可退' },
  answer: '订好了：**周六 18:00，6 人包间**。\n- 最里面的一间，安静\n- 出地铁口走 3 分钟，不用爬楼\n@Duet 写张邀请，发给爸妈。',
  took: { seconds: 12, steps: 5 },
  next: { bot: 'duet' as Vendor, title: '给爸妈写邀请', steps: ['看看平时怎么称呼', '写初稿'] },
  ending: '写好了，你们看看：\n**爸、妈，三十周年快乐！** 周六晚上六点，出地铁口有人接。这顿我们请。',
  /** 电脑左边的其他会话：谁、时间、最后一句、在哪台机器上 */
  others: [
    [['阿树', '林小夏', 'duet', 'grok'], '搬家', '10:02', 'Dots：记下了，一有回信就告诉你们'],
    [['阿树', '林小夏', 'claude', 'codex'], '周五上线', '9:48', '林小夏：登录页一弹键盘，按钮就…'],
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
export const SAME: [Vendor, string] = ['muse', '包间订好了']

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
