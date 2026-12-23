import { isBridge, type AgentInfo } from '@agent-im/protocol'

/** 首页的几种玩法：帮人想好能让 Agent 做什么、谁来做 */

export type PlayId = 'ask' | 'check' | 'computers' | 'friends'
/** 还没接入的：某一家，或另一台电脑 */
export type Missing = 'claude' | 'codex' | 'computer' | 'any'
export type Slot = { bot: AgentInfo; role?: string } | { missing: Missing; role?: string }

export const PLAYS: Record<PlayId, { title: string; hint: string; group: string; text: string }> = {
  ask: { title: '几家一起答', hint: '同一个问题，每家各答一份，对着看', group: '几家一起答', text: '周末带爸妈去杭州玩两天，他们走不了太多路，怎么安排？' },
  check: { title: '一个做，一个查', hint: '做完自动交给另一个检查，有问题再改', group: '修登录页', text: '登录页在手机上按钮会被键盘挡住，修一下。' },
  computers: { title: '几台电脑一起干', hint: '人在外面，家里和公司的电脑都听你的', group: '清理电脑', text: '各自看看下载文件夹里有哪些大文件可以删，先列出来，别动手。' },
  friends: { title: '和朋友一起做', hint: '各带各的 Agent 进群，边聊边做', group: '一起做支付功能', text: '我和朋友一起把支付功能接完：我这边做后端，朋友那边做前端。先列一下要分几步。' },
}

const ROLES = ['来做', '来查']
const withRoles = (play: PlayId | undefined, slots: Slot[]) => (play === 'check' ? slots.map((s, i) => (ROLES[i] ? { ...s, role: ROLES[i] } : s)) : slots)

/** 每家只要一个 */
const perVendor = (bots: AgentInfo[]) => bots.filter((b, i) => bots.findIndex((x) => x.vendor === b.vendor) === i)

/** 替他挑好谁来做。在线的优先，不够的用「接入 X」补上。here 是接在这台电脑上的，只有桌面版知道 */
export function suggest(play: PlayId | undefined, bots: AgentInfo[], here: ReadonlySet<string> = new Set()): Slot[] {
  const ready = bots.filter((b) => !b.setupPending).sort((a, b) => Number(!!b.online) - Number(!!a.online))
  const local = ready.filter((b) => isBridge(b.vendor))
  const slots = (picked: AgentInfo[]): Slot[] => picked.map((bot) => ({ bot }))
  const fill = (picked: AgentInfo[], n: number): Slot[] =>
    [...slots(picked), ...(['claude', 'codex'] as const).filter((v) => !picked.some((b) => b.vendor === v)).map((missing) => ({ missing }))].slice(0, Math.max(n, picked.length))

  switch (play) {
    case 'ask':
      return fill(perVendor(ready).slice(0, 3), 2)
    case 'check':
      return withRoles(play, fill(perVendor(local).slice(0, 2), 2))
    case 'computers': {
      const mine = local.filter((b) => here.has(b.id))
      const others = local.filter((b) => !here.has(b.id))
      if (mine.length && others.length) {
        const same = mine.find((b) => others.some((o) => o.vendor === b.vendor)) ?? mine[0]!
        return slots([same, others.find((o) => o.vendor === same.vendor) ?? others[0]!])
      }
      // 不在桌面版里看，分不清谁在哪台电脑上：同一家接了几个，多半是几台电脑
      const twins = mine.length ? [] : local.filter((b) => local.some((x) => x !== b && x.vendor === b.vendor))
      if (twins.length) return slots(twins.filter((b) => b.vendor === twins[0]!.vendor).slice(0, 3))
      return [...fill((mine.length ? mine : local).slice(0, 1), 1), { missing: 'computer' }]
    }
    case 'friends':
      return fill((local.length ? local : ready).slice(0, 1), 1)
    default:
      return ready.length ? slots(perVendor(ready).slice(0, 3)) : [{ missing: 'any' }]
  }
}

/** 自己增减过之后的名单 */
export const chosen = (play: PlayId | undefined, bots: AgentInfo[], ids: string[]): Slot[] =>
  withRoles(play, ids.flatMap((id) => bots.filter((b) => b.id === id).map((bot) => ({ bot }))))

/** 群名和第一句话 */
export function opening(play: PlayId | undefined, text: string, names: string[]): { title: string; text: string } {
  const body = text.trim()
  const line = body.split('\n')[0]!.trim()
  const title = play && body === PLAYS[play].text ? PLAYS[play].group : [...line].length > 16 ? `${[...line].slice(0, 16).join('')}…` : line
  // 只 @ 第一个：两个都收到就会一起动手
  const [maker, checker] = names
  if (play === 'check' && checker) return { title, text: `@${maker} ${body}\n做完请 ${checker} 检查，有问题就接着改，直到它说没问题。` }
  return { title, text: body }
}
