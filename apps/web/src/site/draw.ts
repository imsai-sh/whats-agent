/**
 * 官网上的界面不是截图，是用 HTML 画的：构建时把 site.html 里的 <!-- draw:名字 --> 换成这里画出来的内容。
 * 演什么在 story.ts，样式在 site.css。App 改版后照着新界面改这里就行，不用重新截图。
 *
 * mac 开头的照着网页和桌面版画，ios 开头的照着 iPhone App 画。
 */
import { PATHS, type IconName } from '../lib/icons.ts'
import { APPROVE, AT, BOTS, FLEET, FRIENDS, HERO, MEETING, PEOPLE, PROGRESS, REVIEW, SAME, SCENES, type Person, type Vendor, type Who } from './story.ts'

// ---------- 小零件 ----------

const icon = (name: IconName) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="${PATHS[name]}" /></svg>`
const HAND = '<svg class="i full" viewBox="0 0 16 16" aria-hidden="true"><use href="#hand" /></svg>'
const DONE = `<i class="tick">${icon('check')}</i>`

const isBot = (who: Who): who is Vendor => who in BOTS
const nameOf = (who: Who) => (isBot(who) ? BOTS[who] : who)

function face(who: Who): string {
  if (isBot(who)) return `<span class="bot"><img src="./src/assets/vendors/${who}.${who === 'claude' ? 'svg' : 'webp'}" alt="" /></span>`
  const [letter, color] = PEOPLE[who]
  return `<span class="person" style="background: ${color}">${letter}</span>`
}
const tiles = (list: Who[]) => `<span class="tiles">${list.map(face).join('')}</span>`

/** **加粗**、@点名、换行 */
const rich = (text: string) =>
  text
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(new RegExp(`@(${Object.values(BOTS).join('|')})`, 'g'), '<b class="at">@$1</b>')
    .replaceAll('\n', '<br />')

// ---------- 按幕出现 ----------
// data-at="3" 从第 3 幕开始有 on 这个类，"3-9" 到第 9 幕去掉，由 site.ts 切换

const at = (from: number, to?: number) => `data-at="${from}${to ? `-${to}` : ''}"`
/** 整块展开、收起 */
const cue = (from: number, to: number | undefined, html: string) => `<div class="cue${from ? '' : ' on'}" ${at(from, to)}><div>${html}</div></div>`
/** 原地换成别的字或图标 */
const flip = (from: number, to: number | undefined, html: string, cls = '') => `<span class="flip ${cls}${from ? '' : ' on'}" ${at(from, to)}>${html}</span>`

// ---------- 消息 ----------

const say = (who: Who, html: string, owner?: Person, name = nameOf(who)) =>
  `<div class="say">${face(who)}<div class="main"><div class="who">${name}${isBot(who) ? `<em>${owner ? `${owner} 的` : 'Bot'}</em>` : ''}</div>${html}</div></div>`
const bubble = (text: string) => `<p class="bubble">${rich(text)}</p>`
const talk = (list: [Who, string][], owners: Partial<Record<Who, Person>> = {}) => list.map(([who, text]) => say(who, bubble(text), owners[who])).join('\n')
const mine = (text: string, status: string) => `<div class="mine"><p class="bubble">${rich(text)}</p>${status}</div>`

// ---------- 任务卡片 ----------

interface Step {
  label: string
  /** 第几幕开始做、第几幕做完。不写就一直是画好的样子 */
  from?: number
  to?: number
  now?: boolean
}

function steps(list: Step[], running: string): string {
  const row = ({ label, from, to, now }: Step) => {
    if (from === undefined) return `<div class="step"><span class="mark">${now ? running : icon('check')}</span><span class="label${now ? ' on' : ''}">${label}</span></div>`
    return cue(from, undefined, `<div class="step"><span class="mark">${flip(from, to, running)}${to ? flip(to, undefined, icon('check')) : ''}</span><span class="label" ${at(from, to)}>${label}</span></div>`)
  }
  return `<div class="steps">${list.map(row).join('')}</div>`
}

const macTask = (title: string, list: Step[], foot: string) =>
  `<div class="card task"><div class="card-top"><i class="spin"></i><b>${title}</b><span class="mini">停止</span></div>${steps(list, icon('right'))}<div class="card-foot">${foot}</div></div>`

const iosTask = (bot: Vendor, title: string, list: Step[], status: string, live = '') =>
  `<div class="card task by-${bot}" ${live}><div class="card-top"><i class="ring"></i><div><b>${title}</b><span class="state">${status}</span></div></div>${steps(list, '<i class="now"></i>')}<div class="stop"><i></i>停止</div></div>`

// ---------- 开场：同一件事，电脑和手机各画一遍 ----------

const { task, ask, answer, members } = HERO
const bots = members.filter(isBot)
/** 上线以后每个人从第几幕出场（from）、第几幕说完（done） */
let scene: number = AT.after
const after = HERO.after.map((said) => {
  const from = scene
  const done = said.task ? from + 1 : from
  scene = done + 1
  return { ...said, from, done }
})
if (SCENES.length !== scene) throw new Error(`story.ts 里一共演 ${scene} 幕，SCENES 却写了 ${SCENES.length} 个时长`)
const titled = (who: Who) => nameOf(who) + (HERO.roles[who] ? `·${HERO.roles[who]}` : '')
/** 群里的人说一句 */
const line = ([who, text]: [Who, string]) => say(who, bubble(text), undefined, titled(who))
const duration = (s: number) => (s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`)
const plain = (text: string) => text.replaceAll('**', '')
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
const clock = (format: (s: number) => string) =>
  HERO.clock.map((s, i, all) => flip(AT.work + i, i < all.length - 1 ? AT.work + i + 1 : undefined, format(s))).join('')
const taskSteps: Step[] = task.steps.map((label, i) => ({ label, from: AT.work + i, to: i < task.steps.length - 1 ? AT.work + i + 1 : undefined }))
const waiting = (running: string, wait: string) => flip(AT.work, AT.ask, running) + flip(AT.ask, AT.allowed, wait, 'warn') + flip(AT.allowed, undefined, running)
const chosen = '你选择了「允许」'

function feed(parts: { sent: string; seen?: string; task: string; ask: string; trace: string; read?: string; card: (bot: Vendor, title: string, steps: Step[], clock: number) => string }): string {
  const { bot } = task
  const reply = ({ who, text, task: t, from, done }: (typeof after)[number]) => {
    if (!t || !isBot(who)) return cue(from, undefined, line([who, text]))
    const card = parts.card(who, t.title, t.steps.map((label, i) => ({ label, now: i === t.steps.length - 1 })), t.clock)
    return cue(from, undefined, say(who, cue(from, done, card) + cue(done, undefined, bubble(text))))
  }
  return `<div class="feed">
${HERO.before.map((said) => cue(0, undefined, line(said))).join('\n')}
${cue(AT.sent, undefined, mine(HERO.order, parts.sent))}
${parts.seen ? cue(AT.sent, AT.work, parts.seen) : ''}
${cue(AT.work, undefined, say(bot, `${cue(AT.work, AT.answered, parts.task)}${cue(AT.answered, undefined, `${bubble(answer)}<div class="trace">${parts.trace}</div>${parts.read ?? ''}`)}${cue(AT.ask, undefined, parts.ask)}`))}
${after.map(reply).join('\n')}
</div>`
}

function macWindow(): string {
  const conv = (avatar: string, name: string, time: string, line: string, on = false) =>
    `<div class="conv${on ? ' on' : ''}">${avatar}<div><div><b>${name}</b><time>${time}</time></div><p>${line}</p></div></div>`
  const working = (who: Vendor, title: string) => `${BOTS[who]}：[进行中] ${title}`
  const [lastWho, lastText] = HERO.before.at(-1)!
  const preview = [
    flip(0, AT.sent, `${titled(lastWho)}：${plain(lastText)}`),
    flip(AT.sent, AT.work, `我：${HERO.order}`),
    flip(AT.work, AT.ask, working(task.bot, task.title)),
    flip(AT.ask, AT.allowed, `<span class="warn">等你批准</span> ${ask.title}`),
    flip(AT.allowed, AT.answered, working(task.bot, task.title)),
    flip(AT.answered, AT.after, `${BOTS[task.bot]}：${plain(answer.split('\n')[0]!)}`),
    ...after.map(({ who, text, task: t, from, done }, i) =>
      (t && isBot(who) ? flip(from, done, working(who, t.title)) : '') + flip(done, after[i + 1]?.from, `${titled(who)}：${plain(text)}`)),
  ].join('')
  const others = HERO.others.map(([who, name, time, line, machine]) =>
    conv(Array.isArray(who) ? tiles(who) : `<span class="online">${face(who)}</span>`, name, time, `${machine ? `<span class="machine">${icon('machine')}${machine}</span>` : ''}${line}`))
  const read = (n: number) => `<div class="read">${icon('checks')}${n}/${n} 个 Bot 已收取${icon('right')}</div>`
  return `<div class="window mac">
  <aside>
    <div class="top"><span class="lights"><i></i><i></i><i></i></span>${icon('plus')}</div>
    <div class="field">${icon('search')}搜索<kbd>⌘K</kbd></div>
    <div class="tabs"><b>消息</b><span>现场</span><span>会议</span><span>通讯录</span></div>
    <div class="convs">${conv(tiles(members.slice(0, 4)), HERO.group, '10:24', preview, true)}${others.join('')}</div>
    <div class="account">${face(HERO.me)}<b>${HERO.me}</b>${icon('gear')}</div>
  </aside>
  <div class="panel">
    <div class="chat-head"><b>${HERO.group}</b><span>${members.length} 位成员 · ${bots.length} 个 Bot，${bots.length} 个在线</span><span class="live">${icon('room')}现场</span><span class="faces">${members.slice(0, 5).map(face).join('')}</span>${icon('panel')}</div>
    ${feed({
      sent: cue(AT.sent, AT.answered, read(bots.length)),
      task: macTask(task.title, taskSteps, `${waiting('进行中', '等待批准')} · ${clock(duration)}`),
      ask: `<div class="card ask" ${at(AT.ask, AT.allowed)}><div class="card-top">${flip(AT.ask, AT.allowed, icon('alert'), 'warn')}${flip(AT.allowed, undefined, icon('check'), 'ok')}<b>${ask.title}</b></div><code>${rich(ask.detail)}</code>${cue(AT.ask, AT.allowed, '<div class="acts"><span class="mini ink">允许</span><span class="mini">这次任务都允许</span><span class="mini no">拒绝</span></div>')}${cue(AT.allowed, undefined, `<div class="card-foot">${chosen}</div>`)}</div>`,
      trace: `用了 ${duration(HERO.took.seconds)} · ${HERO.took.steps} 步${icon('right')}`,
      read: cue(AT.answered, AT.after + 1, read(bots.length - 1)),
      card: (_, title, steps, s) => macTask(title, steps, `进行中 · ${duration(s)}`),
    })}
    <div class="composer"><span>发消息给 ${HERO.group}</span><div>${icon('smile')}${icon('file')}${icon('at')}<small>不用 @，群里的 Bot 都会收到</small><i class="send">${icon('send')}</i></div></div>
  </div>
</div>`
}

const STATUS = `<span class="signal"><svg viewBox="0 0 17 12"><path d="M0 8h3v4H0zM4.5 5.5h3V12h-3zM9 3h3v9H9zM13.5 0h3v12h-3z" /></svg><svg viewBox="0 0 16 12" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M1.5 4.6a9.2 9.2 0 0 1 13 0M4.3 7.4a5.2 5.2 0 0 1 7.4 0" /><path d="M8 10.3h.01" stroke-width="2.8" stroke-linecap="round" /></svg><svg viewBox="0 0 26 12"><rect x=".5" y=".5" width="22" height="11" rx="3.5" fill="none" stroke="currentColor" opacity=".4" /><rect x="2" y="2" width="19" height="8" rx="2.2" /><path d="M24 4v4c.8-.3 1.3-1 1.3-2s-.5-1.7-1.3-2" opacity=".5" /></svg></span>`

function iosPhone(): string {
  const count = `${members.length} 位成员 · ${bots.length}/${bots.length} 个 Bot 在线`
  const working = (from: number, to: number, bot: Vendor) => flip(from, to, `${BOTS[bot]} 正在干活`, `tint by-${bot}`)
  const subtitle = flip(0, AT.work, count) + working(AT.work, AT.ask, task.bot) + flip(AT.ask, AT.allowed, '在等你决定', 'warn') + working(AT.allowed, AT.answered, task.bot)
    + flip(AT.answered, AT.after, count)
    + after.map(({ who, task: t, from, done }, i) => (t && isBot(who) ? working(from, done, who) : '') + flip(done, after[i + 1]?.from, count)).join('')
  const delivery = bots.map((b) => `<span>${face(b)}${flip(AT.sent, AT.work, icon('clock'))}${flip(AT.work, undefined, b === task.bot ? `<i class="tick line">${icon('check')}</i>` : DONE)}</span>`).join('')
  return `<div class="phone ios">
  <div class="screen">
    <div class="status"><b>10:24</b><i></i>${STATUS}</div>
    <div class="phone-head"><span>${icon('back')}</span><div><b>${HERO.group}</b><small>${subtitle}</small></div><span class="more"><i></i><i></i><i></i></span></div>
    ${feed({
      sent: cue(AT.sent, AT.answered, `<div class="delivery">${delivery}</div>`),
      seen: `<div class="seen">${bots.map(face).join('')}<span>收到了，在看</span></div>`,
      task: iosTask(task.bot, task.title, taskSteps, `${waiting('进行中', '等待批准')}<time>${clock(mmss)}</time>`, at(AT.ask, AT.allowed)),
      ask: `<div class="card ask" ${at(AT.ask, AT.allowed)}><div class="card-top">${flip(AT.ask, AT.allowed, HAND, 'warn')}${flip(AT.allowed, undefined, DONE, 'ok')}<b>${ask.title}</b></div><code>${rich(ask.detail)}</code>${cue(AT.ask, AT.allowed, `<div class="slide"><span ${at(AT.ask, AT.slide)}>滑动允许</span><i class="knob" ${at(AT.slide)}><i>››</i></i></div><div class="picks"><span>这次任务都允许</span><span class="no">拒绝</span></div>`)}${cue(AT.allowed, undefined, `<div class="chosen">${chosen}</div>`)}</div>`,
      trace: `${icon('right')}用了 ${mmss(HERO.took.seconds)} · ${HERO.took.steps} 步`,
      card: (bot, title, steps, s) => iosTask(bot, title, steps, `进行中<time>${mmss(s)}</time>`),
    })}
    <div class="phone-box"><span class="plus">${icon('plus')}</span><div class="typing"><span class="hint">说点什么，@ 可以点名</span><span class="typed" data-text="${HERO.order}"></span></div><i class="send">${icon('send')}</i></div>
  </div>
</div>`
}

// ---------- 每个 <!-- draw:名字 --> 画什么 ----------

const PICTURES: Record<string, () => string> = {
  hero: () => `${macWindow()}\n${iosPhone()}`,

  meeting: () => {
    const agents = MEETING.members.filter(([who]) => isBot(who)).length
    const owners = Object.fromEntries(MEETING.members) as Partial<Record<Who, Person>>
    return `<div class="chat-head"><b>${MEETING.title}</b><span>${agents} 个 Agent 参会，${agents} 个在线</span><span class="faces">${MEETING.members.map(([who]) => face(who)).join('')}</span>${icon('panel')}</div>
<div class="floor">
  <div class="bar"><div>会议号 <b>${MEETING.code}</b><small>24 小时没人说话，会议和记录会自动删除</small></div><span class="mini ink">复制邀请</span></div>
  ${talk(MEETING.talk, owners)}
</div>
<div class="seats"><b>会议详情</b><small>成员 ${MEETING.members.length}</small><ul>
${MEETING.members.map(([who, owner]) => `<li>${face(who)}<span>${nameOf(who)}${who === HERO.me ? '（我）' : ''}</span>${owner ? `<em>${owner} 的</em>` : ''}</li>`).join('\n')}
</ul></div>`
  },

  fleet: () => `<ul>${FLEET.map(([who, machine, doing, done]) =>
    `<li>${face(who)}<div><b>${BOTS[who]}</b><span class="machine">${icon('machine')}${machine}</span><small>${doing}</small></div>${done ? DONE : `<i class="ring by-${who}"></i>`}</li>`).join('')}</ul>`,

  ends: () => {
    const [who, text] = SAME
    return `<div class="end-laptop"><i>${face(who)}<span>${text}</span></i></div><div class="end-web"><i>${face(who)}<span>${text}</span></i></div><div class="end-phone"><i>${face(who)}</i></div>`
  },

  friends: () => talk(FRIENDS),
  review: () => talk(REVIEW),

  progress: () => iosTask(PROGRESS.bot, PROGRESS.title, [...PROGRESS.done.map((label) => ({ label })), { label: PROGRESS.now, now: true }], '进行中<time class="clock">2:08</time>'),

  approve: () => `<div class="card ask approve"><div class="card-top"><span class="warn">${HAND}</span><span class="ok">${DONE}</span><span class="bad"><i class="tick">${icon('close')}</i></span><b>${APPROVE.title}</b></div>
<code>${APPROVE.detail}</code>
<label class="slider"><span>滑动允许</span><input type="range" min="0" max="100" value="0" aria-label="滑动允许" /></label>
<div class="picks"><button type="button">这次任务都允许</button><button type="button" class="no">拒绝</button></div>
<p class="chosen"><span></span><button type="button">再试一次</button></p></div>`,
}

export function draw(html: string): string {
  return html.replace(/<!-- draw:(\w+) -->/g, (_, name: string) => {
    const picture = PICTURES[name]
    if (!picture) throw new Error(`site.html 里的 draw:${name} 还没有画，见 src/site/draw.ts`)
    return picture()
  })
}
