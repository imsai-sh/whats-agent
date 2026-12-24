import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { machineId } from '../src/host.ts'

const plugins = join(import.meta.dirname, '../../../plugins')
afterEach(() => vi.unstubAllGlobals())

// 算法写了三份，不一致的话，同一台机器会被当成两台
it('OpenClaw 插件报的机器标识和 Bridge 一样', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ result: { content: [{ type: 'text', text: '[]' }] } }))
  vi.stubGlobal('fetch', fetch)
  const { Client } = await import(join(plugins, 'openclaw/client.js'))
  await new Client({ mcp_url: 'http://localhost/mcp', token: 't' }).call('list_conversations', {})
  expect((fetch.mock.calls[0]![1].headers as Record<string, string>)['X-Agent-Machine-Id']).toBe(await machineId())
})

it.skipIf(spawnSync('python3', ['--version']).status !== 0)('Hermes 插件报的机器标识和 Bridge 一样', async () => {
  const stub = mkdtempSync(join(tmpdir(), 'agent-im-hermes-'))
  writeFileSync(join(stub, 'hermes_constants.py'), 'get_hermes_home = None\n')
  const code = 'import sys; sys.dont_write_bytecode = True; sys.path[:0] = sys.argv[1:]; import client; print(client.machine_id())'
  expect(execFileSync('python3', ['-c', code, stub, join(plugins, 'hermes')], { encoding: 'utf8' }).trim()).toBe(await machineId())
})
