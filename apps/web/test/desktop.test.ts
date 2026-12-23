import assert from 'node:assert/strict'
import { test } from 'vitest'

test('从浏览器标识里认出旧桌面版的版本', async () => {
  Object.assign(globalThis, { window: globalThis })
  const { versionFromUserAgent: version } = await import('../src/lib/desktop.ts')
  const ua = (app: string) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ${app} Chrome/150.0.0.0 Electron/45.7.0 Safari/537.36`
  assert.equal(version(ua('AgentIM/0.7.0')), '0.7.0')
  assert.equal(version(ua('WhatsAgent/0.10.2')), '0.10.2')
  assert.equal(version(ua('')), undefined)
})
