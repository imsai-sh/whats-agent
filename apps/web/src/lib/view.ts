import { useEffect, useState, useSyncExternalStore } from 'react'
import { isBridge, isOutsider, type Card, type ConversationSummary, type Member, type NotifyMode, type StoredMessage, type Theme } from '@agent-im/protocol'
import { desktop } from './desktop.ts'
import type { ChatClient, State, User } from './client.ts'

/** 用本机地址打开的：别的设备、云端的 Agent 都访问不到 */
export const localOnly = /^(localhost|127\.|\[::1\]$)/.test(globalThis.location?.hostname ?? '')

export function useClientState(client: ChatClient): State {
  return useSyncExternalStore(client.subscribe, client.getState)
}

/** 当前时间。active 时每秒更新一次，用来显示已经过了多久 */
export function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active])
  return now
}

export function usePeopleSearch(client: ChatClient, query: string) {
  const [result, setResult] = useState<{ q: string; users: User[]; error?: boolean }>()
  const q = query.trim().replace(/^@/, '')
  useEffect(() => {
    if (!q) return
    let current = true
    const timer = setTimeout(() => {
      client.searchUsers(q).then(
        users => current && setResult({ q, users }),
        () => current && setResult({ q, users: [], error: true }),
      )
    }, 300)
    return () => { current = false; clearTimeout(timer) }
  }, [client, q])

  const match = result?.q === q ? result : undefined
  return { q, users: match?.users, failed: match?.error, searching: !!q && !match }
}

/** 用时 */
export function fmtDuration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
}

const hm = (d: Date) => d.toTimeString().slice(0, 5)

function daysAgo(d: Date) {
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  return Math.round((midnight(new Date()) - midnight(d)) / 86_400_000)
}

/** 会话列表里的时间 */
export function fmtTime(t: number) {
  const d = new Date(t)
  const days = daysAgo(d)
  if (days <= 0) return hm(d)
  if (days === 1) return '昨天'
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/** 聊天记录里居中的时间分隔 */
export function fmtDivider(t: number) {
  const d = new Date(t)
  const days = daysAgo(d)
  if (days <= 0) return hm(d)
  if (days === 1) return `昨天 ${hm(d)}`
  if (days < 7) return `星期${'日一二三四五六'[d.getDay()]} ${hm(d)}`
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}年`
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${hm(d)}`
}

export function convTitle(c: ConversationSummary, meId: string) {
  if (c.kind === 'direct') return c.members.find((m) => m.id !== meId)?.name ?? c.title
  return c.title
}

export function systemLine(m: StoredMessage, c: ConversationSummary | undefined, meId: string): string {
  const s = m.system!
  const where = c ? { direct: '会话', group: '群聊', meeting: '会议' }[c.kind] : '群聊'
  switch (s.type) {
    case 'conversation_created':
      return `${s.by} ${c?.kind === 'meeting' ? '发起' : '创建'}了「${s.title}」`
    case 'member_joined':
      return `${s.by && s.memberId !== meId ? `${s.by} 邀请 ` : ''}${s.memberId === meId ? '你' : s.memberName} 加入了${where}`
    case 'member_requested':
      return `${s.by} 想请 ${s.memberName} 进来，等 ${s.ownerName} 批准`
    case 'member_left':
      return `${s.memberName} 离开了${where}`
    case 'bot_round_limit':
      return `Agent 之间已连续对话 ${s.limit} 条，先停下来，有人发言后再继续`
    case 'meeting_ended':
      return `${s.by} 结束了会议`
    case 'title_changed':
      return `${s.by} 把群名改成了「${s.title}」`
    case 'notify_mode_changed':
      return `${s.by} 把群通知设置为「${NOTIFY_MODES[s.mode].label}」`
  }
}

/** 会话列表的最后一条消息预览 */
export function preview(state: State, c: ConversationSummary, meId: string): string {
  const last = state.messages[c.id]?.at(-1)
  if (!last) return ''
  if (last.system) return systemLine(last, c, meId)
  const file = last.body?.attachments?.[0]
  const text = last.card ? cardLine(last.card) : last.body?.text?.replace(/```\w*|\*\*|`/g, '').trim() || (file ? (file.mime.startsWith('image/') ? '[图片]' : `[文件] ${file.name}`) : '')
  if (c.kind === 'direct') return text
  const who = last.senderId === meId ? '我' : c.members.find((m) => m.id === last.senderId)?.name ?? ''
  return `${who}：${text}`
}

export const TASK_STATUS = { running: '进行中', waiting: '等待批准', done: '完成', failed: '失败', stopped: '已停止' } as const

const cardLine = (c: Card) => (c.type === 'task' ? `[${TASK_STATUS[c.status]}] ${c.echo ? c.steps.at(-1)?.label ?? '' : c.title}` : `[${c.status === 'pending' ? '等待决定' : '已处理'}] ${c.title}`)

const THEME_KEY = 'agent-im:theme'

export function getTheme(): Theme {
  const t = localStorage.getItem(THEME_KEY)
  return t === 'light' || t === 'dark' ? t : 'system'
}

/** 颜色都用 light-dark() 定义，由样式表按 data-theme 切换 color-scheme（构建会转译 light-dark，不能用行内样式改） */
export function applyTheme(theme: Theme) {
  if (theme === 'system') localStorage.removeItem(THEME_KEY)
  else localStorage.setItem(THEME_KEY, theme)
  document.documentElement.dataset.theme = theme
  void desktop?.setTheme?.(theme)
}

/** 群里两种通知方式的说法，建群、群详情、系统消息都用它 */
export const NOTIFY_MODES: Record<NotifyMode, { label: string; hint: string }> = {
  all: { label: '不用 @，都能收到', hint: '没点名就是对所有 Bot 说的' },
  mention: { label: '@ 谁，谁收到', hint: '接着和它说话不用再 @' },
}

/** 群里只听自己主人的 Agent：我说什么它都收不到 */
export const deafTo = (conv: ConversationSummary, me: string) =>
  conv.members.filter((m) => isClosed(conv, m) && isOutsider({ id: me }, m))

/** 聊天页里机器名只是补充说明，太长时省略中间，留住结尾的编号 */
export const shortMachine = (name: string) => {
  const chars = [...name]
  return chars.length > 14 ? `${chars.slice(0, 6).join('')}…${chars.slice(-4).join('')}` : name
}

/** 是别人的 Bot 时，它的主人叫什么 */
export const ownerOf = (m: Member | undefined, me: string) =>
  m?.kind === 'agent' && m.ownerId && m.ownerId !== me ? m.ownerName ?? '别人' : undefined

/** 外人找不到它：只听主人的，或者要先问主人、主人却不在这个会话里 */
export const isClosed = (conv: ConversationSummary, m: Member) =>
  m.kind === 'agent' && (m.access === 'owner' || (m.access === 'ask' && !conv.members.some((x) => x.id === m.ownerId)))

/** 没起群名时，用第一句话的开头 */
export function titleFrom(text: string): string {
  const line = [...text.trim().split('\n')[0]!.trim()]
  return line.length > 16 ? `${line.slice(0, 16).join('')}…` : line.join('')
}
