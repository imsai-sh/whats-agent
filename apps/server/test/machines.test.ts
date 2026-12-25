import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachineInfo } from '@agent-im/protocol'
import { Bridge, Store } from '@agent-im/bridge'
import { afterAll, expect, it } from 'vitest'
import type { Engine } from '../../../packages/bridge/src/engine.ts'
import { machineName } from '../../../packages/bridge/src/host.ts'
import { enroll, leave, Machine, readJoined } from '../../../packages/bridge/src/machine.ts'
import { rejects, until, useServer } from './harness.ts'

/** 服务器上的常驻程序对着真实服务端跑，只把 Agent 换成脚本 */
const files = mkdtempSync(join(tmpdir(), 'agent-im-machine-'))
const bridgeFile = join(files, 'whatsagent.mjs')
// 不去查真的 Orca
process.env.AGENT_IM_ORCA = join(import.meta.dirname, '../../../packages/bridge/test/fakes/orca')
const t = useServer({ bridgeFile })
const stops: (() => Promise<unknown>)[] = []
afterAll(() => Promise.all(stops.map((s) => s())))

type Alice = Awaited<ReturnType<typeof t.human>>
const codeOf = async (owner: Alice) => ((await owner.post('/machines')).command as string).split(' ').at(-1)!
const machines = async (owner: Alice): Promise<MachineInfo[]> => (await owner.get('/agents')).machines

async function setup(opts: { program?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-im-machine-')))
  const engine = (command: string): Engine => ({ command, run: async () => '好了', folders: async () => [] })
  const none = engine('no-such-agent')
  const owner = await t.human('Alice')
  const file = join(root, 'machine.json')
  await enroll(fetch, file, t.url, await codeOf(owner))
  const logs: string[] = []
  let machine: Machine | undefined
  const bridge = new Bridge({
    store: new Store(join(root, 'bridge.json')), home: join(root, 'bots'), plugins: join(root, 'plugins'), onChange: () => machine?.changed(),
    engines: { claude: none, codex: engine('node'), antigravity: none, dsh: engine('node'), workbuddy: none },
  })
  machine = new Machine({ joined: readJoined(file)!, bridge, plugins: join(root, 'plugins'), log: (m) => logs.push(m), ...opts })
  const stop = new AbortController()
  const ended = machine.run(stop.signal)
  stops.push(async () => (stop.abort(), await ended, await bridge.stop()))
  const info = async () => (await machines(owner))[0]!
  await until(async () => (await info()).found.some((a) => a.vendor === 'codex'))
  const toggle = async (json: object) => owner.post(`/machines/${(await info()).id}/agents`, json)
  return { root, file, logs, owner, bridge, ended, info, toggle }
}

it('在客户端里打开开关就接好，能聊天；关掉就停，再打开接着用', async () => {
  const s = await setup()
  const { agentId } = await s.toggle({ vendor: 'codex', agent: '' })
  // 返回时现状已经是新的，界面不会先弹回去
  expect((await s.info()).bots).toMatchObject([{ agentId, vendor: 'codex', enabled: true }])
  expect(JSON.stringify(await s.info())).not.toContain(s.root)
  await until(async () => (await s.info()).bots[0]!.online)
  const dm = await s.owner.directWith(agentId)
  await s.owner.send(dm, '在吗')
  await until(async () => (await s.owner.messages(dm)).some((m) => m.body?.text === '好了'))

  expect(await s.toggle({ agentId, enabled: false })).toEqual({})
  expect((await s.info()).bots[0]).toMatchObject({ enabled: false, online: false })
  await s.owner.send(dm, '还在吗')
  await s.toggle({ agentId, enabled: true })
  await until(async () => (await s.owner.messages(dm)).filter((m) => m.body?.text === '好了').length === 2)
})

it('Orca 的 Bot：在哪台机器下面点的接入，授权后就在哪台上，后面不用再报', async () => {
  const s = await setup()
  const mine = async (id: string) => (await s.owner.get('/agents')).agents.find((a: { id: string }) => a.id === id)
  const pair = (code: string) => t.api('/agent/pair', { method: 'POST', json: { code } })

  // 服务器上的：主人在客户端里点
  const { code, prompt, agentId } = await s.toggle({ vendor: 'orca', agent: 'b-1' })
  expect(agentId).toBeUndefined()
  expect(prompt).toContain(code)
  const first = await pair(code)
  const { name } = await s.info()
  expect(await mine(first.agent_id)).toMatchObject({ vendor: 'orca', name: '巡检', machine: name, localId: 'b-1' })

  // 这台电脑上的：桌面版的接入程序先记下机器
  const next = await s.owner.post('/pairings', { vendor: 'orca', name: '第二个' })
  expect(await s.bridge.connect({ server: t.url, code: next.code, vendor: 'orca', id: 'b-1' })).toEqual({})
  const second = await pair(next.code)
  expect(await mine(second.agent_id)).toMatchObject({ machine: (await machineName()).slice(0, 40), localId: 'b-1' })

  // 用过的接入码、别家的 Bot 都不行
  await expect(s.bridge.connect({ server: t.url, code: next.code, vendor: 'orca', id: 'b-1' })).rejects.toThrow('接入码无效')
  const grok = await s.owner.post('/pairings', { vendor: 'grok', name: 'g' })
  await expect(s.bridge.connect({ server: t.url, code: grok.code, vendor: 'orca', id: 'b-1' })).rejects.toThrow('参数不正确')
})

it('改名后上面的 Bot 跟着显示新名字；没扫描到的、别人的都开不了', async () => {
  const s = await setup()
  const { agentId } = await s.toggle({ vendor: 'dsh', agent: '' })
  const { id } = await s.info()
  await t.api(`/machines/${id}`, { method: 'PATCH', token: s.owner.token, json: { name: '杭州' } })
  const machine = async () => (await s.owner.get('/agents')).agents.find((a: { id: string }) => a.id === agentId).machine
  expect(await machine()).toBe('杭州')
  // 它照常收消息，主机名不会盖掉主人起的名字
  await until(async () => (await s.info()).bots[0]!.online)
  expect(await machine()).toBe('杭州')

  expect(await s.toggle({ vendor: 'claude', agent: '' })).toEqual({ error: '这台服务器上找不到它了' })
  expect(await s.toggle({ agentId: 'a_other', enabled: true })).toEqual({ error: '参数不正确' })
  const eve = await t.human('Eve')
  expect(await machines(eve)).toEqual([])
  expect(await eve.post(`/machines/${id}/agents`, { agentId, enabled: false })).toEqual({ error: '找不到这台服务器' })
  await rejects(eve.delete(`/machines/${id}`), /404/)
})

it('移除后服务器上的程序停下来，Bot 断开，聊天记录留着', async () => {
  const s = await setup()
  const { agentId } = await s.toggle({ vendor: 'codex', agent: '' })
  const dm = await s.owner.directWith(agentId)
  await s.owner.delete(`/machines/${(await s.info()).id}`)
  expect(await s.ended).toBe('removed')
  expect(await machines(s.owner)).toEqual([])
  const [{ token }] = JSON.parse(readFileSync(join(s.root, 'bridge.json'), 'utf8'))
  expect((await t.call('/mcp', { method: 'POST', token, json: {} })).status).toBe(401)
  expect(await s.owner.directWith(agentId)).toBe(dm)
  // 自己再退出一次也不报错
  await leave(fetch, readJoined(s.file)!)
})

it('命令行真的能登记、常驻，移除后自己正常退出', async () => {
  const owner = await t.human('Carol')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agent-im-machine-')))
  const cli = (...args: string[]) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../../../packages/bridge/src/cli.ts'), ...args], { env: { PATH: process.env.PATH, HOME: home, SHELL: '/bin/sh' }, stdio: 'ignore' })
    return { child, code: once(child, 'exit').then(([code]) => code) }
  }
  expect(await cli('join', '--server', t.url, '--code', await codeOf(owner)).code).toBe(0)
  const service = cli('run')
  stops.push(async () => service.child.kill())
  await until(async () => (await machines(owner))[0]!.online)
  await owner.delete(`/machines/${(await machines(owner))[0]!.id}`)
  expect(await service.code).toBe(0)
}, 40_000)

it('一次性码只能用一次；不在线时马上说清楚', async () => {
  const owner = await t.human('Alice')
  const code = await codeOf(owner)
  const file = join(files, 'once.json')
  await enroll(fetch, file, t.url, code)
  await rejects(enroll(fetch, join(files, 'twice.json'), t.url, code), /已失效/)
  const [m] = await machines(owner)
  expect(m).toMatchObject({ online: false, found: [] })
  expect(await owner.post(`/machines/${m!.id}/agents`, { vendor: 'codex', agent: '' })).toEqual({ error: expect.stringContaining('不在线') })
})

it('名字听服务器上的程序的；换了主机名还是这台，主人起的名字带过去', async () => {
  const owner = await t.human('Alice')
  const file = join(files, 'named.json')
  await enroll(fetch, file, t.url, await codeOf(owner))
  const { token } = readJoined(file)!
  const name = async () => (await machines(owner))[0]!.name
  const { id } = (await machines(owner))[0]!
  const rename = (name: string) => t.api(`/machines/${id}`, { method: 'PATCH', token: owner.token, json: { name } })
  const sync = async (device: string | undefined, name: string | undefined, shown: string) => {
    const abort = new AbortController()
    // 名字可能本来就对，得等这次真的处理完
    await t.app.db.run('UPDATE machines SET last_poll_at = 0 WHERE id = $1', [id])
    const poll = t.api('/machine/sync', { method: 'POST', token, signal: abort.signal, json: { found: [], bots: [], name, device } }).catch(() => {})
    await until(async () => (await machines(owner))[0]!.online)
    expect((await machines(owner))[0]!.name).toBe(shown)
    abort.abort()
    await poll
  }
  expect(await name()).toBe((await machineName()).slice(0, 40))
  await sync('a'.repeat(32), 'web-01', 'web-01')
  await rename('杭州')
  await sync('b'.repeat(32), 'web-02', '杭州')
  // 旧版程序不报名字
  await sync(undefined, undefined, '杭州')
  await rename('')
  expect(await name()).toBe('web-02')
})

it('上报的内容只留认识的字段', async () => {
  const owner = await t.human('Alice')
  const file = join(files, 'report.json')
  await enroll(fetch, file, t.url, await codeOf(owner))
  const { token } = readJoined(file)!
  const abort = new AbortController()
  const sync = t.api('/machine/sync', {
    method: 'POST', token, signal: abort.signal,
    json: { found: [{ vendor: 'evil', id: '' }, null, { vendor: 'openclaw', id: 'main', name: 'Molty', secret: 'x' }], bots: [{ vendor: 'codex', agentId: 'a_1', name: 'C', enabled: true, dir: '/root' }], extra: 1 },
  }).catch(() => {})
  const [m] = await until(async () => {
    const list = await machines(owner)
    return list[0]?.found.length && list
  })
  expect(m!.found).toEqual([{ vendor: 'openclaw', id: 'main', name: 'Molty' }])
  expect(m!.bots).toEqual([{ agentId: 'a_1', name: 'C', vendor: 'codex', enabled: true, online: false, working: 0 }])
  abort.abort()
  await sync
})

it('站点有新版就换上并重启；跑不起来的不换', async () => {
  const good = 'process.exit(0)//新版'
  const program = join(mkdtempSync(join(tmpdir(), 'agent-im-machine-')), 'whatsagent.mjs')
  writeFileSync(program, '//旧版')
  const s = await setup({ program })
  // 不等这一轮轮询结束
  const publish = async (content: string) => {
    writeFileSync(bridgeFile, content)
    const { id } = await s.info()
    await until(() => t.app.live.waiting(`machine:${id}`))
    t.app.live.fire(`machine:${id}`)
  }
  await publish('process.exit(1)//坏的')
  await until(() => s.logs.some((l) => l.startsWith('没能更新')))
  expect(readFileSync(program, 'utf8')).toBe('//旧版')
  await publish(good)
  expect(await s.ended).toBe('updated')
  expect(readFileSync(program, 'utf8')).toBe(good)
  expect(existsSync(`${program}.new.mjs`)).toBe(false)
})

it('安装脚本里写好了站点地址；程序和脚本不用登录就能下载', async () => {
  const script = await (await t.call('/install.sh')).text()
  expect(script).toContain(`site='${t.app.config.publicUrl}'`)
  writeFileSync(bridgeFile, '//程序')
  expect(createHash('sha256').update(await (await t.call('/install/whatsagent.mjs')).text()).digest('hex')).toBe(createHash('sha256').update('//程序').digest('hex'))
})
