import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { antigravity, isAllowed, label } from '../src/acp.ts'
import type { Host, Turn } from '../src/engine.ts'
import { machineId, machineName } from '../src/host.ts'
import { Bridge, Store } from '../src/index.ts'
import { inside } from '../src/paths.ts'
import { gitRoot, Projects } from '../src/projects.ts'

/** 用 fakes 里的假程序顶替真的命令行 Agent */
let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-im-local-')))
  vi.stubEnv('PATH', join(import.meta.dirname, 'fakes') + delimiter + process.env.PATH)
  vi.stubEnv('OPENCLAW_STATE_DIR', join(root, 'claw'))
  vi.stubEnv('HERMES_HOME', join(root, 'hermes'))
  vi.stubEnv('FAKE_LOG', join(root, 'log'))
  vi.stubEnv('AGENT_IM_ORCA', 'no-orca')
})
afterEach(() => vi.unstubAllEnvs())

function acp(prompt: string, more: Partial<Turn> & { choice?: 'once' | 'deny' } = {}) {
  const asked: string[] = []
  const steps = new Map<string, string>()
  const sessions: string[] = []
  const said: string[] = []
  const host: Host = {
    session: (id) => sessions.push(id),
    say: (text) => said.push(text),
    step: (s) => steps.set(s.id, `${s.status} ${s.label}`),
    approve: async (title) => (asked.push(title), more.choice ?? 'once'),
    ask: async () => undefined,
  }
  const answer = antigravity.run({ prompt, instructions: '规则', cwd: root, signal: new AbortController().signal, ...more }, host)
  return { answer, asked, steps, sessions, said }
}

it.runIf(process.platform === 'darwin')('ACP：沙箱里的命令、自己文件夹里的修改和克隆不问，其他的问；回答只取最后一段', async () => {
  const r = acp('干活')
  expect(await r.answer).toBe('做完了：yes,yes,yes,yes,yes')
  expect(r.asked).toEqual(['允许运行 npm publish？', '允许修改 x/.git/hooks/pre-commit？'])
  expect([...r.steps.values()].slice(0, 2)).toEqual(['done 运行 npm test', 'done 运行 npm publish'])
})

it('ACP：完全访问时不进沙箱，什么都不问', async () => {
  const r = acp('干活', { full: true, choice: 'deny' })
  expect(await r.answer).toBe('做完了：yes,yes,yes,yes,yes')
  expect(r.asked).toEqual([])
  // 动手前说的先发出去，最后的回答不重复发
  expect(r.said).toEqual(['我先看看。'])
  expect(await acp('参数', { full: true }).answer).toBe('acp --dangerously-skip-permissions')
  expect(await acp('参数').answer).toBe('acp --sandbox')
})

it('ACP：被拒绝后没再说话，也不会说成做完了', async () => {
  const r = acp('被拒绝就闭嘴', { choice: 'deny' })
  expect(await r.answer).toBe('没有做「运行 rm -rf /」，因为你拒绝了。')
  expect([...r.steps.values()]).toEqual(['failed 运行 rm -rf /'])
})

it('ACP：接着之前的会话，会话没了就新开；停止和没登录都说清楚', async () => {
  expect(await acp('你好', { sessionId: 'old' }).answer).toBe('会话 old')
  const lost = acp('你好', { sessionId: 'gone' })
  expect(await lost.answer).toBe('会话 new')
  expect(lost.sessions).toEqual(['new'])

  const stop = new AbortController()
  const long = acp('很久的事', { signal: stop.signal })
  await vi.waitFor(() => expect(long.sessions).toHaveLength(1))
  stop.abort(new Error('停'))
  await expect(long.answer).rejects.toThrow('停')

  vi.stubEnv('FAKE_LOGGED_OUT', '1')
  await expect(acp('你好').answer).rejects.toThrow('还没登录，请先在终端里运行 agy login')
  expect(await antigravity.folders()).toEqual([{ dir: '/a', at: Date.UTC(2026, 0, 2) }, { dir: '/b', at: 0 }])
})

it('ACP：只在出界时才来问的 Agent，每次都要主人批准', () => {
  const write = { toolCallId: '1', title: 'write', kind: 'other', rawInput: { file_path: join(root, 'a.ts') } }
  expect(isAllowed(write, root)).toBe(false)
  expect(label(write, root)).toBe('修改 a.ts')
  expect(isAllowed({ toolCallId: '2', title: 'bash', rawInput: { command: 'npm i' } }, root)).toBe(false)
  expect(isAllowed({ toolCallId: '3', title: 'send_mail', rawInput: {} }, root, () => true)).toBe(false)
})

it('软链接指向外面的，算在外面', () => {
  mkdirSync(join(root, 'home'))
  symlinkSync(root, join(root, 'home/out'))
  symlinkSync(join(root, 'nothing'), join(root, 'home/dangling'))
  expect(inside(join(root, 'home'), 'new/a.ts')).toBe(true)
  expect(inside(join(root, 'home'), '..a')).toBe(true)
  expect(inside(join(root, 'home'), 'out/a.ts')).toBe(false)
  expect(inside(join(root, 'home'), 'dangling')).toBe(false)
})

it('从使用记录里找项目：worktree 算到主仓库，去重，最近的在前，不含 Bot 自己的副本', async () => {
  for (const p of ['app/.git/worktrees/fix', 'app/src', 'fix', 'lib/.git', 'plain', 'bots/dsh/app/.git']) mkdirSync(join(root, p), { recursive: true })
  writeFileSync(join(root, 'fix/.git'), `gitdir: ${root}/app/.git/worktrees/fix\n`)
  expect(gitRoot(join(root, 'fix'))).toBe(join(root, 'app'))
  const at = { app: 1, 'app/src': 2, lib: 5, fix: 9, plain: 10, 'bots/dsh/app': 11 }
  const folders = Object.entries(at).map(([d, at]) => ({ dir: join(root, d), at }))
  const engine = { command: 'agy', run: async () => '', folders: async () => folders }
  const broken = { ...engine, folders: async () => Promise.reject(new Error('没登录')) }
  const missing = { ...engine, command: 'agent-im-no-such-command' }
  expect(await new Projects([engine, broken, missing], join(root, 'bots')).recent()).toEqual([join(root, 'app'), join(root, 'lib')])
})

it('Orca：用它自己的命令列出这台机器上的 Bot；接入只上报是哪台机器上的哪个，不改它的配置', async () => {
  vi.stubEnv('AGENT_IM_ORCA', join(import.meta.dirname, 'fakes/orca'))
  const fetch = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ ok: true }))
  const bridge = new Bridge({ store: new Store(join(root, 'bots.json')), fetch: fetch as never, home: join(root, 'bots') })
  expect((await bridge.scan('https://im.example')).filter((a) => a.vendor === 'orca')).toEqual([{ vendor: 'orca', id: 'b-1', name: '巡检' }])
  expect(await bridge.connect({ server: 'https://im.example/', code: 'ABCD2345', vendor: 'orca', id: 'b-1' })).toEqual({})
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe('https://im.example/api/agent/place')
  expect(JSON.parse(init.body)).toEqual({ code: 'ABCD2345', id: 'b-1', name: await machineName(), device: await machineId() })
  expect(readFileSync(join(root, 'log'), 'utf8')).toBe('orca bot list --environment local --json\n')
  expect(bridge.list()).toEqual([])
})

it('OpenClaw、Hermes：逐个扫描出来，点一下装插件、配对、重启 Gateway', async () => {
  for (const p of ['claw/agents/main', 'claw/agents/work', 'claw/agents/Bad Name', 'claw/workspace', 'claw/workspace-work', 'hermes/profiles/writer', 'hermes/profiles/empty']) mkdirSync(join(root, p), { recursive: true })
  writeFileSync(join(root, 'claw/workspace/IDENTITY.md'), '- **Name:**\n  _(pick something you like)_\n')
  writeFileSync(join(root, 'claw/workspace-work/IDENTITY.md'), '- **Name:** Molty\n')
  for (const p of ['hermes', 'hermes/profiles/writer']) writeFileSync(join(root, p, 'config.yaml'), '')
  const old = { token: 'old', agent_id: 'a_old', name: 'x', mcp_url: 'https://old.example/mcp' }
  writeFileSync(join(root, 'hermes/agent-im.json'), JSON.stringify(old))

  const members = [{ id: 'a_1' }, { id: 'u_me', is_your_owner: true }]
  const fetch = vi.fn(async (url: string) =>
    url.endsWith('/mcp')
      ? Response.json({ result: { content: [{ type: 'text', text: JSON.stringify([{ members }]) }] } })
      : Response.json({ token: 'aim_t', agent_id: 'a_1', name: 'Hermes', mcp_url: 'https://im.example/mcp' }))
  const bridge = new Bridge({ store: new Store(join(root, 'bots.json')), fetch: fetch as never, home: join(root, 'bots') })
  const scan = async () => (await bridge.scan('https://im.example')).filter((a) => a.vendor === 'openclaw' || a.vendor === 'hermes')
  expect(await scan()).toEqual([
    { vendor: 'openclaw', id: 'main', name: 'OpenClaw' },
    { vendor: 'openclaw', id: 'work', name: 'Molty' },
    { vendor: 'hermes', id: 'default', name: 'Hermes', elsewhere: 'old.example' },
    { vendor: 'hermes', id: 'writer', name: 'writer' },
  ])

  expect(await bridge.connect({ server: 'https://im.example/', code: 'ABCD2345', vendor: 'hermes', id: 'default' })).toEqual({ agentId: 'a_1' })
  const file = join(root, 'hermes/agent-im.json')
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ token: 'aim_t', agent_id: 'a_1', name: 'Hermes', mcp_url: 'https://im.example/mcp' })
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readdirSync(join(root, 'hermes')).filter((f) => f.endsWith('.bak'))).toHaveLength(1)
  expect(readdirSync(join(root, 'hermes/plugins/agent-im'))).toContain('plugin.yaml')
  expect((await scan())[2]).toMatchObject({ agentId: 'a_1' })

  // 刚装的就是最新的。旧版的才提示更新，更新后不留旧文件，身份不变
  expect(await bridge.outdated('https://im.example')).toEqual([])
  const plugin = join(root, 'hermes/plugins/agent-im')
  writeFileSync(join(plugin, 'plugin.yaml'), 'name: agent-im\nversion: 0.1.0\n')
  writeFileSync(join(plugin, 'removed.py'), '')
  expect(await bridge.outdated('https://other.example')).toEqual([])
  expect(await bridge.outdated('https://im.example')).toEqual([{ vendor: 'hermes', id: 'default', name: 'Hermes' }])
  expect(await bridge.update('hermes', 'default')).toEqual({})
  expect(readdirSync(plugin)).not.toContain('removed.py')
  expect(await bridge.outdated('https://im.example')).toEqual([])
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ token: 'aim_t' })
  await expect(bridge.update('hermes', 'writer')).rejects.toThrow('还没有接入')

  vi.stubEnv('FAKE_BUSY', '1')
  expect((await bridge.update('hermes', 'default')).note).toContain('正在干活，没有打断它')
  expect((await bridge.connect({ server: 'https://im.example', code: 'ABCD2345', vendor: 'openclaw', id: 'work' })).note).toContain('openclaw gateway restart')
  expect(readFileSync(join(root, 'log'), 'utf8').trim().split('\n').map((l) => l.replace(/ \/\S+/, ' <路径>'))).toEqual([
    'hermes plugins enable agent-im --no-allow-tool-override', 'hermes gateway restart --detach',
    'hermes plugins enable agent-im --no-allow-tool-override', 'hermes gateway restart --detach',
    'hermes plugins enable agent-im --no-allow-tool-override', 'hermes gateway restart --detach',
    'openclaw plugins install <路径> --force --accept-capabilities', 'openclaw config set channels.agent-im.accounts.work.enabled true',
    // 主人加在原有名单后面
    'openclaw config get commands --json', 'openclaw config set commands.ownerAllowFrom ["telegram:1","agent-im:u_me"] --strict-json', 'openclaw gateway restart',
  ])
  await expect(bridge.connect({ server: 'https://im.example', code: 'ABCD2345', vendor: 'openclaw', id: '../x' })).rejects.toThrow('重新扫描')
  expect(fetch).toHaveBeenCalledTimes(3)
})
