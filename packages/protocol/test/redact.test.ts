import { describe, expect, it } from 'vitest'
import { redact } from '../src/index.ts'

// 样例都在运行时拼出来：源码里不留任何看起来像真密钥的字符串
const run = (n: number) => 'a1B2c3D4'.repeat(Math.ceil(n / 8)).slice(0, n)
const pem = (kind: string, end = true) =>
  `-----BEGIN ${kind}PRIVATE ${'KEY'}-----\n${run(64)}\n${end ? `-----END ${kind}PRIVATE ${'KEY'}-----` : ''}`

describe('密钥脱敏', () => {
  it.each([
    ['sk-' + 'ant-' + run(40)],
    ['sk-' + 'proj-' + run(40)],
    ['sk-' + run(32)],
    ['sk_' + 'live_' + run(24)],
    ['ghp' + '_' + run(36)],
    ['github' + '_pat_' + run(50)],
    ['AI' + 'za' + run(35)],
    ['AK' + 'IA' + 'ABCD2345'.repeat(2)],
    ['xo' + 'xb-' + run(24)],
    ['aim' + '_' + run(32)],
    [pem('')],
    [pem('RSA ')],
    [pem('OPENSSH ', false)],
  ])('%#', (secret) => {
    const out = redact(`结果：${secret}\n`)
    expect(out).toContain('[已隐藏密钥]')
    expect(out).not.toContain(run(12))
    expect(out.startsWith('结果：')).toBe(true)
  })

  it('只隐藏值，保留变量名和连接串的其余部分', () => {
    expect(redact(`DB_PASSWORD=${run(16)} npm start`)).toBe('DB_PASSWORD=[已隐藏密钥] npm start')
    expect(redact(`postgres://app:${run(10)}@db:5432/im`)).toBe('postgres://app:[已隐藏密钥]@db:5432/im')
  })

  it('普通内容原样保留', () => {
    for (const s of [
      '把 token 数量限制在 4096 以内，API_KEY 从环境变量读',
      'const TOKEN = process.env.SLACK_TOKEN',
      'git@github.com:a/b.git https://example.com:8080/path?x=1',
      'sk-learn 1.5.0 / task-1234567890123456789012345',
      'commit 262c295f0e1d2c3b4a5968778695a4b3c2d1e0f1',
    ]) expect(redact(s)).toBe(s)
  })
})
