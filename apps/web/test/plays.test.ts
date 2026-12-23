import { expect, it } from 'vitest'
import type { AgentInfo } from '@agent-im/protocol'
import { chosen, opening, PLAYS, suggest, type Slot } from '../src/lib/plays.ts'

const bot = (id: string, vendor: string, online = true) => ({ id, vendor, name: id, online }) as AgentInfo
const names = (slots: Slot[]) => slots.map((s) => ('bot' in s ? s.bot.id : `缺 ${s.missing}`))
const claude = bot('Claude', 'claude')
const home = bot('Claude · 家', 'claude')
const codex = bot('Codex', 'codex')
const grok = bot('Grok Bot', 'grok')

it('什么都没接入时，告诉他先接谁', () => {
  expect(names(suggest(undefined, []))).toEqual(['缺 any'])
  expect(names(suggest('ask', []))).toEqual(['缺 claude', '缺 codex'])
  expect(names(suggest('check', [codex, grok]))).toEqual(['Codex', '缺 claude'])
  expect(names(suggest('computers', []))).toEqual(['缺 claude', '缺 computer'])
  expect(names(suggest('friends', []))).toEqual(['缺 claude'])
})

it('一起答：每家一个，在线的优先', () => {
  expect(names(suggest('ask', [bot('旧', 'dsh', false), claude, home, grok, codex]))).toEqual(['Claude', 'Grok Bot', 'Codex'])
  expect(names(suggest('ask', [{ ...grok, setupPending: true }, claude]))).toEqual(['Claude', '缺 codex'])
})

it('几台电脑：桌面版分得清哪个在这台，网页上按同一家接了几个猜', () => {
  expect(names(suggest('computers', [claude, home]))).toEqual(['Claude', 'Claude · 家'])
  expect(names(suggest('computers', [claude, codex]))).toEqual(['Claude', '缺 computer'])
  // 同一台电脑上建了两个，不算两台
  expect(names(suggest('computers', [claude, home], new Set(['Claude', 'Claude · 家'])))).toEqual(['Claude', '缺 computer'])
  expect(names(suggest('computers', [codex, claude, home], new Set(['Codex', 'Claude'])))).toEqual(['Claude', 'Claude · 家'])
})

it('一个做一个查：第一句话只 @ 来做的那个', () => {
  expect(chosen('check', [claude, codex], ['Codex', 'Claude', '没了的'])).toEqual([{ bot: codex, role: '来做' }, { bot: claude, role: '来查' }])
  const { title, text } = opening('check', PLAYS.check.text, ['Claude', 'Codex'])
  expect(title).toBe('修登录页')
  expect(text).toMatch(/^@Claude 登录页/)
  expect(text).toContain('做完请 Codex 检查')
  expect(text).not.toContain('@Codex')
})

it('自己写的内容取开头当群名', () => {
  expect(opening('ask', ' 晚饭吃什么 \n随便', ['Claude'])).toEqual({ title: '晚饭吃什么', text: '晚饭吃什么 \n随便' })
  expect(opening(undefined, '一二三四五六七八九十一二三四五六七', []).title).toBe('一二三四五六七八九十一二三四五六…')
})
