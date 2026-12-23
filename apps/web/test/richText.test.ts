import assert from 'node:assert/strict'
import { test } from 'vitest'
import { tokenize } from '../src/lib/richText.ts'

test('普通文字原样保留，未闭合的标记不吞字', () => {
  for (const s of ['1 * 2 ** 3', '`没闭合', '```\n没闭合的代码', 'a_b__c', '第一行\n\n第二行\n']) {
    assert.deepEqual(tokenize(s), [{ t: 'text', v: s }])
  }
  assert.deepEqual(tokenize(''), [])
})

test('代码块里的内容不再解析，前后的空行不重复', () => {
  assert.deepEqual(tokenize('看这里：\n\n```ts\nconst a = "**b**" // @小明\n\nf()\n```\n\n完', ['小明']), [
    { t: 'text', v: '看这里：' },
    { t: 'pre', lang: 'ts', v: 'const a = "**b**" // @小明\n\nf()' },
    { t: 'text', v: '完' },
  ])
})

test('识别行内代码、加粗、标题和点名，长名字优先', () => {
  assert.deepEqual(tokenize('# 标题\n**给 @小明明** 用 `**x**`', ['小明', '小明明']), [
    { t: 'bold', children: [{ t: 'text', v: '标题' }] },
    { t: 'text', v: '\n' },
    { t: 'bold', children: [{ t: 'text', v: '给 ' }, { t: 'mention', v: '@小明明' }] },
    { t: 'text', v: ' 用 ' },
    { t: 'code', v: '**x**' },
  ])
})

test('链接只接受 http(s)，句末标点留在正文', () => {
  assert.deepEqual(tokenize('见 https://example.com/a?b=1. 和[文档](https://example.com/d)，[坏](javascript:alert(1))'), [
    { t: 'text', v: '见 ' },
    { t: 'link', v: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
    { t: 'text', v: '. 和' },
    { t: 'link', v: '文档', href: 'https://example.com/d' },
    { t: 'text', v: '，[坏](javascript:alert(1))' },
  ])
})
