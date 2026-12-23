import { expect, test } from 'vitest'
import { isNewer } from '../src/index.ts'

test('版本号按数字比较', () => {
  for (const [a, b] of [['0.10.0', '0.9.9'], ['1.0', '0.9.0'], ['0.9.1', '0.9'], ['2.0.0', '1.99.99']] as const) {
    expect(isNewer(a, b), `${a} > ${b}`).toBe(true)
    expect(isNewer(b, a), `${b} < ${a}`).toBe(false)
  }
  expect(isNewer('0.9.0', '0.9.0')).toBe(false)
  expect(isNewer('1.0', '1.0.0')).toBe(false)
  for (const bad of ['', 'latest', '1.0.0-beta', '<b>9</b>']) expect(isNewer(bad, '0.1.0')).toBe(false)
})
