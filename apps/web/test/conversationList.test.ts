import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { AgentInfo, ConversationSummary, Member } from '@agent-im/protocol'
import { groupRows, listItems } from '../src/lib/conversationList.ts'

const me: Member = { id: 'me', name: '我', kind: 'human' }
const contact: Member = { id: 'friend', name: '小明', kind: 'human' }
const bot: AgentInfo = { id: 'bot', name: '助手', ownerId: me.id, vendor: 'grok', createdAt: 1 }
function conversation(id: string, lastAt: number, kind: 'group' | 'direct', ...members: Member[]): ConversationSummary {
  return { id, lastAt, kind, title: '讨论组', members: [me, ...members], lastSeq: 1, readSeq: 1, notifyMode: 'all' }
}

test('Bot 及私聊合为一行，未完成配置的 Bot 也可见', () => {
  const pending = { ...bot, id: 'pending', setupPending: true, createdAt: 2 }
  const chat = conversation('direct', 4, 'direct', { ...bot, kind: 'agent' })
  const state = { agents: [bot, pending], conversations: [chat] }
  const rows = listItems(state, me.id)
  assert.deepEqual(rows.map(row => row.id), [bot.id, pending.id])
  assert.equal(rows[0]?.bot, bot)
  assert.equal(rows[0]?.conversation, chat)
  assert.equal(rows[1]?.bot?.setupPending, true)
  assert.equal(rows[1]?.conversation, undefined)
  assert.equal(listItems(state, me.id, 'Grok').length, 2)
  assert.equal(listItems(state, me.id, 'Grok Bot').length, 2)
  assert.equal(listItems({ ...state, agents: [] }, me.id).length, 0)
})

test('保留同名群聊和不同账号的同名联系人，不列出自己或别人的 Bot', () => {
  const other: Member = { id: 'other', kind: 'agent', name: '助手', ownerId: contact.id }
  const first = conversation('group1', 6, 'group', contact, other)
  const second = conversation('group2', 8, 'group', contact, { ...contact, id: 'another' })
  const state = { agents: [], conversations: [first, second] }
  const ids = listItems(state, me.id).map(row => row.id)
  assert.deepEqual(ids, ['group2', 'group1', contact.id, 'another'])
  assert.equal(listItems(state, me.id, '小明').length, 2)
})

test('和别人的 Bot 单聊过才列出来，单独成组，按产品名也能搜到', () => {
  const other: Member = { id: 'other', kind: 'agent', name: '助手', ownerId: contact.id, ownerName: contact.name, vendor: 'codex' }
  const state = { agents: [bot], conversations: [conversation('d', 5, 'direct', other)] }
  const rows = listItems(state, me.id)
  assert.equal(rows.find(row => row.id === 'other')?.theirs, other)
  assert.deepEqual(groupRows(rows).map(g => [g.label, g.rows.map(r => r.id)]), [['我的 Bot', [bot.id]], ['别人的 Bot', ['other']]])
  assert.deepEqual(listItems(state, me.id, 'codex').map(row => row.id), ['other'])
})

test('同群联系人和搜索结果复用最新私聊，清空搜索后不保留陌生人', () => {
  const group = conversation('g', 3, 'group', contact)
  const direct = conversation('d', 5, 'direct', contact)
  const older = conversation('d2', 2, 'direct', contact)
  const state = { agents: [], conversations: [older, group, direct] }
  const users = [
    { id: contact.id, displayName: contact.name, username: 'user1' },
    { id: 'new', displayName: '新朋友', username: 'user2' },
  ]
  const rows = listItems(state, me.id, 'user', users)
  assert.deepEqual(rows.map(row => row.id), [contact.id, 'new'])
  assert.equal(rows[0]?.conversation, direct)
  assert.equal(rows[0]?.username, 'user1')
  assert.deepEqual(listItems(state, me.id, '', users).map(row => row.id), [contact.id, group.id])
})

test('会议单独成组，参会的人不会变成联系人', () => {
  const meeting = { ...conversation('m', 3, 'group', contact), kind: 'meeting' as const }
  const rows = listItems({ agents: [], conversations: [meeting] }, me.id)
  assert.deepEqual(groupRows(rows).map(g => [g.label, g.rows.map(r => r.id)]), [['会议', ['m']]])
})
