import { expect, it } from 'vitest'
import { mentionedIn } from '../src/mentions.ts'

const members = [{ id: 'wang', name: '小王' }, { id: 'codex', name: '小王的 Codex' }, { id: 'li', name: '小李' }, { id: 'li2', name: '小李' }]

it('一个名字是另一个的开头时，只算长的那个', () => {
  expect(mentionedIn('@小王的 Codex 看一下', members)).toEqual(['codex'])
  expect(mentionedIn('@小王 @小王的 Codex 看一下', members)).toEqual(['codex', 'wang'])
  expect(mentionedIn('@小李 小王', members)).toEqual(['li', 'li2'])
  expect(mentionedIn('@小王的 codex 看一下', members)).toEqual(['codex'])
})
