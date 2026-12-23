import { describe, expect, it } from 'vitest'
import type { Card, ConversationSummary, Member, StoredMessage, TaskCard } from '@agent-im/protocol'
import { activityOf, floorOf, FLOORS, isFloor, stack, takeSeats } from '../src/lib/room.ts'
import { askingSpot, deskLayout, ROOM, sofaLayout } from '../src/room/plan.ts'

const NOW = 1_000_000_000
const bot: Member = { id: 'a', kind: 'agent', name: 'Codex', online: true }
let seq = 0
const say = (card: Card, senderId = 'a'): StoredMessage => ({ seq: ++seq, id: `m${seq}`, conversationId: 'c', senderId, senderKind: 'agent', mentions: [], card, createdAt: NOW })
const task = (over: Partial<TaskCard>) => say({ type: 'task', title: '修登录', status: 'running', steps: [], startedAt: NOW, updatedAt: NOW, ...over })
const ask = (status: 'pending' | 'decided', title = '可以重启吗？') => say({ type: 'decision', title, options: [], status, ownerId: 'me', updatedAt: NOW })
const steps: TaskCard['steps'] = [{ id: '1', label: '读代码', status: 'done' }, { id: '2', label: '跑测试', status: 'running' }]

describe('Agent 在现场的样子', () => {
  it('显示正在做的那一步，做完的才算数', () => {
    expect(activityOf(bot, [task({ steps })], NOW)).toMatchObject({ doing: 'working', line: '跑测试', steps: 1 })
    expect(activityOf(bot, [task({ echo: true })], NOW)).toMatchObject({ doing: 'working', line: '正在处理' })
  })
  it('有事等主人决定时优先显示，先处理最早的那件', () => {
    const first = ask('pending', '先问的')
    const a = activityOf(bot, [task({ status: 'waiting', steps }), ask('decided'), first, ask('pending', '后问的')], NOW)
    expect(a).toMatchObject({ doing: 'waiting', line: '先问的' })
    expect(a.decision).toBe(first)
  })
  it('只看最近一次任务，做完十分钟后恢复空闲', () => {
    expect(activityOf(bot, [task({}), task({ status: 'done', endedAt: NOW, steps })], NOW).doing).toBe('done')
    expect(activityOf(bot, [task({ status: 'done', endedAt: NOW - 11 * 60_000, steps })], NOW)).toMatchObject({ doing: 'idle', steps: 0 })
    expect(activityOf(bot, [task({ status: 'failed', endedAt: NOW, note: '连不上' })], NOW)).toMatchObject({ doing: 'failed', line: '连不上' })
  })
  it('离线的不算在干活；别人的任务不算它的', () => {
    expect(activityOf({ ...bot, online: false }, [task({ steps })], NOW)).toMatchObject({ doing: 'offline', steps: 1 })
    expect(activityOf({ ...bot, id: 'b' }, [task({ steps })], NOW).doing).toBe('idle')
  })
})

describe('座位', () => {
  it('坐下的不动，走了的空出来', () => {
    expect(takeSeats(['a', 'b', 'c'], ['c', 'a', 'd'], new Set(), 4)).toEqual(['a', 'c', 'd'])
  })
  it('坐满时，正忙的顶替闲着的，忙的不会被顶掉', () => {
    expect(takeSeats(['a', 'b'], ['a', 'b', 'c'], new Set(['c', 'b']), 2)).toEqual(['c', 'b'])
    expect(takeSeats(['a', 'b'], ['a', 'b', 'c'], new Set(['a', 'b', 'c']), 2)).toEqual(['a', 'b'])
    expect(takeSeats([], ['a', 'b', 'c'], new Set(['c']), 2)).toEqual(['c', 'a'])
  })
})

const mine: Member = { ...bot, ownerId: 'me' }
const person: Member = { id: 'me', kind: 'human', name: '我' }
const group = (id: string, lastAt = 0, members = [person, mine]) => ({ id, kind: 'group', title: id, notifyMode: 'all', members, lastSeq: 0, lastAt, readSeq: 0 }) as ConversationSummary
const floor = (id: string, lastAt = 0, messages: StoredMessage[] = []) => floorOf(group(id, lastAt), messages, 'me', NOW)

describe('整栋楼', () => {
  it('只有带 Agent 的群和没散的会才是一层楼', () => {
    expect(isFloor(group('a'))).toBe(true)
    expect(isFloor(group('a', 0, [person]))).toBe(false)
    expect(isFloor({ ...group('a'), kind: 'direct' })).toBe(false)
    expect(isFloor({ ...group('a'), meeting: { endedAt: NOW } as ConversationSummary['meeting'] })).toBe(false)
  })
  it('分得清等我决定和等别人决定', () => {
    expect(floor('a', 0, [ask('pending')])).toMatchObject({ mine: ['a'], waiting: ['a'], working: 0 })
    expect(floorOf(group('a', 0, [person, { ...bot, ownerId: 'other' }]), [ask('pending')], 'me', NOW)).toMatchObject({ mine: [], waiting: ['a'] })
  })
  it('等我决定的在一楼，其次是最近活跃的；排好后不再换楼层', () => {
    const order = stack([floor('旧', 1), floor('新', 9), floor('等我', 0, [ask('pending')])], [])
    expect(order).toEqual(['等我', '新', '旧'])
    expect(stack([floor('旧', 99), floor('新', 9), floor('等我', 0), floor('刚建的', 100)], order)).toEqual(['等我', '新', '旧', '刚建的'])
  })
  it('楼满了，等我决定的和打开着的群也一定有一层', () => {
    const all = Array.from({ length: FLOORS + 2 }, (_, i) => floor(`${i}`, 100 - i))
    const order = stack(all, [])
    expect(order).toHaveLength(FLOORS)
    expect(stack(all, order, '9')).toContain('9')
    const busy = all.map((f) => floor(f.conv.id, f.conv.lastAt, [ask('pending')]))
    expect(stack(busy, stack(busy, []), '9')).toContain('9')
    expect(stack(all.with(8, floor('8', 0, [ask('pending')])), order)).toContain('8')
  })
})

it('来多少人都坐得下：桌子不重叠、不出墙，沙发放得进一面墙', () => {
  for (let n = 1; n <= 12; n++) {
    const { desk, width } = deskLayout(n), all = Array.from({ length: n }, (_, i) => desk(i))
    for (const [i, a] of all.entries()) {
      expect(Math.abs(a.x) + width / 2).toBeLessThan(ROOM.w / 2 - 1)
      for (const b of all.slice(i + 1)) if (a.z === b.z) expect(Math.abs(a.x - b.x)).toBeGreaterThan(width + 0.35)
      expect(askingSpot(i, n).x).toBeLessThan(ROOM.w / 2)
    }
  }
  for (let n = 1; n <= 7; n++) expect(sofaLayout(n).length).toBeLessThan(ROOM.d - 0.8)
})
