import { taskEnded, type ConversationSummary, type DecisionCard, type Member, type StoredMessage, type TaskCard } from '@agent-im/protocol'

/** 「现场」里一个 Agent 此刻的样子。全部从会话消息推出来，不另存状态 */
export interface Activity {
  doing: 'idle' | 'working' | 'waiting' | 'done' | 'failed' | 'offline'
  /** 桌前屏幕上的一句话：正在做的那一步，或者要主人决定的事 */
  line: string
  /** 做完了几步，桌上就摞几块 */
  steps: number
  /** 点开看的那张任务卡片 */
  task?: StoredMessage
  /** 等主人决定的卡片。有好几张时先处理最早的 */
  decision?: StoredMessage
}

/** 干完活多久之内还算「刚完成」 */
const FRESH = 10 * 60_000

export function activityOf(agent: Member, messages: StoredMessage[], now: number): Activity {
  const own = messages.filter((m) => m.senderId === agent.id && m.card)
  const task = own.findLast((m) => m.card!.type === 'task')
  const decision = own.find((m) => m.card!.type === 'decision' && m.card!.status === 'pending')
  const card = task?.card as TaskCard | undefined
  const steps = card?.steps.filter((s) => s.status !== 'running').length ?? 0
  const at = (doing: Activity['doing'], line: string, done = steps): Activity => ({ doing, line, steps: done, task, decision })

  if (agent.online === false) return at('offline', '离线', card && !taskEnded(card) ? steps : 0)
  if (decision) return at('waiting', (decision.card as DecisionCard).title)
  if (!card) return at('idle', '')
  if (card.status === 'waiting') return at('waiting', '等待批准')
  if (card.status === 'running') {
    const step = card.steps.findLast((s) => s.status === 'running') ?? card.steps.at(-1)
    return at('working', step?.label ?? (card.echo ? '正在处理' : card.title))
  }
  if (now - (card.endedAt ?? card.updatedAt) > FRESH) return at('idle', '', 0)
  if (card.status === 'failed') return at('failed', card.note ?? '没做成')
  return at('done', card.status === 'stopped' ? '已停止' : '完成')
}

/**
 * 房间坐不下所有人时，谁有座位。
 * 坐下的不换位置，免得画面跳来跳去；只有正忙的没座位时，才请一个闲着的让座。
 */
export function takeSeats(seated: string[], ids: string[], busy: Set<string>, size: number): string[] {
  const seats = seated.filter((id) => ids.includes(id)).slice(0, size)
  const standing = ids.filter((id) => !seats.includes(id))
  for (const id of [...standing.filter((x) => busy.has(x)), ...standing.filter((x) => !busy.has(x))]) {
    if (seats.length < size) seats.push(id)
    else if (busy.has(id)) {
      const idle = seats.findLastIndex((x) => !busy.has(x))
      if (idle >= 0) seats[idle] = id
    }
  }
  return seats
}

/** 一层楼、一个房间最多放下多少 */
export const FLOORS = 8
const AGENTS = 12
const PEOPLE = 7

export interface Seating { agents: string[]; people: string[] }
/** 一个群此刻的样子 */
export interface Floor {
  conv: ConversationSummary
  doing: Map<string, Activity>
  seats: Seating
  /** 等我决定的 Agent，最早的那件在前 */
  mine: string[]
  /** 等着主人（不一定是我）决定的 */
  waiting: string[]
  working: number
}

/** 有 Agent 的群和正在开的会，每个是一层楼 */
export const isFloor = (c: ConversationSummary) => c.kind !== 'direct' && !c.meeting?.endedAt && c.members.some((m) => m.kind === 'agent')

/** seated 是上一次谁坐在哪，尽量不换 */
export function floorOf(conv: ConversationSummary, messages: StoredMessage[], me: string, now: number, seated: Seating = { agents: [], people: [] }): Floor {
  const agents = conv.members.filter((m) => m.kind === 'agent'), people = conv.members.filter((m) => m.kind === 'human')
  const doing = new Map(agents.map((a) => [a.id, activityOf(a, messages, now)]))
  const are = (...states: Activity['doing'][]) => agents.filter((a) => states.includes(doing.get(a.id)!.doing))
  // 坐不下时，正忙的、在线的、我的优先
  const rank = (m: Member) => (m.online ? 0 : 2) + (m.ownerId === me ? 0 : 1)
  const spoke = (id: string) => messages.findLast((m) => m.senderId === id)?.seq ?? 0
  const ids = (list: Member[]) => list.map((m) => m.id)
  const waiting = are('waiting')
  return {
    conv, doing,
    seats: {
      agents: takeSeats(seated.agents, ids(agents.toSorted((a, b) => rank(a) - rank(b))), new Set(ids(are('working', 'waiting'))), AGENTS),
      people: takeSeats(seated.people, ids(people.toSorted((a, b) => Number(b.id === me) - Number(a.id === me) || spoke(b.id) - spoke(a.id))), new Set([me]), PEOPLE),
    },
    mine: ids(waiting.filter((a) => a.ownerId === me && doing.get(a.id)!.decision).sort((a, b) => doing.get(a.id)!.decision!.seq - doing.get(b.id)!.decision!.seq)),
    waiting: ids(waiting),
    working: are('working').length,
  }
}

/**
 * 哪些群住进楼里，从一楼往上排：等我决定的在最下面，其次是最近活跃的。
 * 排好后不再换楼层，免得找不到；open 是打开着的那一层，一定留着。
 */
export function stack(floors: Floor[], seated: string[], open?: string): string[] {
  const order = floors.toSorted((a, b) => Number(b.mine.length > 0) - Number(a.mine.length > 0) || b.conv.lastAt - a.conv.lastAt)
  const busy = new Set(floors.filter((f) => f.mine.length || f.conv.id === open).map((f) => f.conv.id))
  const ids = takeSeats(seated, order.map((f) => f.conv.id), busy, FLOORS)
  return open && !ids.includes(open) ? ids.with(-1, open) : ids
}
