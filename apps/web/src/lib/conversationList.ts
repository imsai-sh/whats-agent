import { VENDORS, type AgentInfo, type ConversationSummary, type Member } from '@agent-im/protocol'
import type { State, User } from './client.ts'

export type ListItem = {
  id: string
  name: string
  /** 人的头像编号 */
  avatar?: string
  conversation?: ConversationSummary
  /** 我的 Bot */
  bot?: AgentInfo
  /** 和我单聊的、别人的 Bot */
  theirs?: Member
  username?: string
  sharedGroup?: string
  time: number
}

/** 搜产品代号或显示名称都能找到 */
const matchVendor = (vendor: string | undefined, q: string) =>
  !!vendor && (vendor.includes(q) || !!(VENDORS as Record<string, { label: string }>)[vendor]?.label.toLowerCase().includes(q))

// 同一个对象只保留一行。按账号合并 Bot、私聊和同群联系人，群聊本身按会话 ID 保留。
export function listItems(
  { agents, conversations }: Pick<State, 'agents' | 'conversations'>,
  me: string,
  query = '',
  results: User[] = [],
) {
  const rows = new Map<string, ListItem>()
  for (const bot of agents) rows.set(bot.id, { id: bot.id, name: bot.name, bot, time: bot.createdAt })
  for (const c of conversations) {
    const other = c.kind === 'direct' ? c.members.find(m => m.id !== me) : undefined
    // 我的 Bot 的资料和私聊可能分两次送达，不要暂时把它当成别人的。
    if (other?.kind === 'agent' && other.ownerId === me && !rows.has(other.id)) continue
    const theirs = other?.kind === 'agent' && other.ownerId !== me ? other : undefined
    const id = other?.id ?? c.id
    const existing = rows.get(id)?.conversation
    if (existing && existing.lastAt >= c.lastAt) continue
    rows.set(id, { ...rows.get(id), id, name: other?.name ?? c.title, avatar: other?.avatar, conversation: c, ...(theirs ? { theirs } : {}), time: c.lastAt })
  }
  for (const c of conversations) {
    if (c.kind !== 'group') continue
    for (const m of c.members) {
      if (m.kind === 'human' && m.id !== me && !rows.has(m.id)) {
        rows.set(m.id, { id: m.id, name: m.name, avatar: m.avatar, sharedGroup: c.title, time: 0 })
      }
    }
  }
  const q = query.trim().toLowerCase()
  for (const u of results) {
    if (!q || u.id === me) continue
    rows.set(u.id, { time: 0, ...rows.get(u.id), id: u.id, name: u.displayName, avatar: u.avatar, username: u.username })
  }
  return [...rows.values()]
    .filter(row => !q || row.username || row.name.toLowerCase().includes(q) || matchVendor((row.bot ?? row.theirs)?.vendor, q) || row.bot?.machine?.toLowerCase().includes(q))
    .sort((a, b) => b.time - a.time)
}

/** 通讯录和搜索结果共用的分组，空组不返回 */
export function groupRows(rows: ListItem[]) {
  const kind = (r: ListItem) => r.conversation?.kind
  return [
    { label: '我的 Bot', rows: rows.filter(r => r.bot) },
    { label: '别人的 Bot', rows: rows.filter(r => r.theirs) },
    { label: '群聊', rows: rows.filter(r => kind(r) === 'group') },
    { label: '会议', rows: rows.filter(r => kind(r) === 'meeting') },
    { label: '联系人', rows: rows.filter(r => !r.bot && !r.theirs && kind(r) !== 'group' && kind(r) !== 'meeting') },
  ].filter(g => g.rows.length)
}
