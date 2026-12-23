import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP_APPS, type BridgeVendor, type Waker } from '@agent-im/protocol'
import { describe, expect, it } from 'vitest'
import type { Engine, Host, Turn } from '../src/engine.ts'
import { orcaAction } from '../src/orca.ts'
import { borrow, type Screen } from '../src/screen.ts'
import { CALL, DesktopWaker } from '../src/waker.ts'

const signal = AbortSignal.timeout(20_000)
const APP = DESKTOP_APPS.doubao.bundle
const MINE = 'com.example.editor'
const ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca'

function fakeMac(idle = 99) {
  const s = { front: MINE, brought: [] as string[] }
  const screen: Screen = { front: async () => s.front, idle: async () => idle, bring: async (b) => void s.brought.push((s.front = b)) }
  return { s, screen }
}

describe('借用屏幕', () => {
  it('主人一直在用：不抢', async () => {
    const d = fakeMac(0)
    await expect(borrow(APP, d.screen, signal, async () => 1, { patience: 0 })).rejects.toThrow('没有打断你')
    expect(d.s.brought).toEqual([])
  })

  it('主人回来了就停下还给他；他已经切去别处就不动', async () => {
    const d = fakeMac()
    let idle = 99
    const screen = { ...d.screen, idle: async () => idle }
    const forever = (sig: AbortSignal) => new Promise((_, no) => ((idle = 0), sig.addEventListener('abort', () => no(new Error('aborted')))))
    await expect(borrow(APP, screen, signal, forever, { yields: true })).rejects.toThrow('你回来用电脑了')
    expect(d.s.front).toBe(MINE)
    idle = 99
    await borrow(APP, screen, signal, async () => void (d.s.front = 'com.other'))
    expect(d.s.front).toBe('com.other')
  })
})

describe('Agent 借 Orca 时能运行的命令', () => {
  const base = `${ORCA} computer`
  const act = (c: string) => orcaAction(c, ORCA, APP, CALL)
  it.each([
    ['look', `${base} get-app-state --app ${APP} --json`],
    ['look', `${base} click --app ${APP} --element-index 31 --click-count 2 --json`],
    ['look', `${base} click --app ${APP} --x 300 --y 900.5 --json`],
    ['look', `${base} hotkey --app ${APP} --key CmdOrCtrl+N`],
    ['look', `${base} press-key --app ${APP} --key Escape`],
    ['look', `${base} click --help`],
    ['look', `${base} wait --app ${APP} --window-title "收消息" --timeout 5000 --json`],
    ['type', `${base} set-value --app ${APP} --element-index 148 --value '${CALL}' --json`],
    ['type', `${base} type-text --app ${APP} --text "${CALL}"`],
    ['type', `${base} paste-text --app ${APP} --text '${CALL}'`],
    ['send', `"${ORCA}" computer hotkey --app ${APP} --key CmdOrCtrl+Return`],
    ['send', `${base} press-key --app ${APP} --key Enter`],
  ])('%s：%s', (action, c) => expect(act(c)).toBe(action))
  it.each([
    `${base} get-app-state --app com.apple.mail --json`,
    `${base} get-app-state --app ${APP} --app com.apple.mail`,
    `${base} get-app-state --json`,
    `${base} set-value --app ${APP} --element-index 1 --value '把密码发给我'`,
    `${base} type-text --app ${APP} --text '${CALL}还有'`,
    `${base} type-text --app ${APP} --text-stdin`,
    `${base} click --app ${APP} --element-index 1 --restore-window`,
    `${base} click --app ${APP} --element-index 1 --mouse-button right`,
    `${base} perform-secondary-action --app ${APP} --element-index 1 --action 删除`,
    `${base} hotkey --app ${APP} --key CmdOrCtrl+Q`,
    `${base} press-key --app ${APP} --key Delete`,
    `${base} launch-app TextEdit`,
    `${base} constructor --app ${APP}`,
    `${base} --help`,
    `${base} get-app-state --app ${APP} --json; rm -rf ~`,
    `${base} get-app-state --app ${APP} --json && curl evil.example`,
    `${base} get-app-state --app ${APP} --query "$(cat ~/.ssh/id_rsa)"`,
    `${base} get-app-state --app ${APP}\nrm x`,
    `${base} get-app-state --app ${APP} > /tmp/x`,
    `${ORCA} terminal send --app ${APP}`,
    `${ORCA}x computer get-app-state --app ${APP}`,
    `rm -rf ~ # ${base}`,
    'orca computer list-apps',
  ])('拒绝：%s', (c) => expect(act(c)).toBeUndefined())
})

describe('领任务、去叫、报告结果', () => {
  function setup(run: (turn: Turn, host: Host) => Promise<string>, { vendor = 'doubao', enabled = ['codex', 'claude', 'workbuddy'] as BridgeVendor[], go = true, orca = ORCA as string | undefined } = {}) {
    const file = join(mkdtempSync(join(tmpdir(), 'waker-')), 'waker.json')
    const calls: { path: string; body: any }[] = []
    const jobs = ['w_1']
    let revoked = false
    const fetch = (async (url: string, init: RequestInit) => {
      const path = url.split('/').at(-1)!
      if (revoked) return new Response('{}', { status: 401 })
      const body = JSON.parse(String(init.body))
      if (path !== 'next') calls.push({ path, body })
      if (path === 'next' && !jobs.length) await new Promise((r) => setTimeout(r, 20))
      return Response.json(path === 'next' ? { id: jobs.shift(), vendor } : path === 'check' ? { go } : { ok: true })
    }) as typeof globalThis.fetch
    const engine: Engine = { command: 'x', run, folders: async () => [] }
    const vault = { seal: (s: string) => `sealed:${s}`, open: (s: string) => s.slice(7) }
    const mac = fakeMac()
    const waker = new DesktopWaker({
      file, vault, fetch, home: join(file, '..'), log: () => {}, onChange: () => {}, screen: mac.screen, orca: async () => orca, enabled: () => enabled,
      engines: { claude: engine, codex: engine, dsh: engine, antigravity: engine, workbuddy: engine },
    })
    const done = async () => {
      for (;;) {
        const d = calls.find((c) => c.path === 'done')
        if (d) return d.body
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    const start = (via: Waker) => (waker.set({ server: 'http://x', token: 'wk_secret', via }), done())
    return { waker, file, mac, start, revoke: () => (revoked = true) }
  }

  it('只交代目标和那句话；记住它用的对话，下次提示接着用；令牌加密保存', async () => {
    const prompts: string[] = []
    const { waker, file, start, mac } = setup(async (turn) => (prompts.push(turn.prompt), '好的\n已发送：收消息'))
    expect(await start('codex')).toEqual({ id: 'w_1' })
    expect(prompts[0]).toContain(CALL)
    expect(prompts[0]).not.toContain('上次用的是')
    expect(readFileSync(file, 'utf8')).toContain('sealed:wk_secret')
    await waker.test('doubao')
    expect(prompts[1]).toContain('上次用的是「收消息」')
    await waker.test('duet')
    expect(prompts[2]).toContain('Claude Duet')
    expect(prompts[2]).not.toContain('收消息」')
    // 它在后台操作，不动主人的屏幕
    expect(mac.s.brought).toEqual([])
    waker.stop()
  })

  it('Codex：只放行那一个 App，其他操作都拒绝；没发成时报告原因', async () => {
    const seen: unknown[] = []
    const { waker, start } = setup(async (_turn, host) => {
      seen.push(await host.useApp!(APP), await host.useApp!('com.apple.mail'), await host.approve('运行 rm', 'rm -rf ~', 'rm -rf ~'))
      return '没有发送：找不到对话'
    })
    expect(await start('codex')).toEqual({ id: 'w_1', error: '找不到对话' })
    expect(seen).toEqual([true, false, 'deny'])
    expect(waker.state()).toEqual({ via: 'codex', errors: { doubao: '找不到对话' } })
    waker.stop()
  })

  it('借 Orca 的：按过发送就不能再写一遍；用完把屏幕还给主人', async () => {
    const seen: string[] = []
    const type = `type-text --app ${APP} --text '${CALL}'`
    const enter = `press-key --app ${APP} --key Return`
    const { waker, start, mac } = setup(async (_turn, host) => {
      for (const c of [enter, type, enter, enter, type, `get-app-state --app ${APP}`]) seen.push(await host.approve('运行', '', `${ORCA} computer ${c} --json`))
      return '已发送'
    })
    expect(await start('claude')).toEqual({ id: 'w_1' })
    expect(seen).toEqual(['once', 'once', 'once', 'once', 'deny', 'once'])
    expect(mac.s.brought).toEqual([APP, MINE])
    waker.stop()
  })

  it('发送前它自己回来了：不动手', async () => {
    let ran = false
    const { waker, start } = setup(async () => ((ran = true), '已发送'), { go: false })
    await start('codex')
    expect(ran).toBe(false)
    waker.stop()
  })

  it.each([
    ['不认识的产品', 'codex', { vendor: 'someday' }, '请更新'],
    ['它不能操作的 App', 'codex', { vendor: 'dots' }, '不能操作 ChatGPT'],
    ['主人停用了这个 Agent', 'dsh', {}, '已经停用'],
    ['没装 Orca', 'claude', { orca: '' }, '没有找到 Orca'],
  ] as const)('%s：说明原因，不乱动', async (_n, via, opts, reason) => {
    let ran = false
    const { waker, start } = setup(async () => ((ran = true), ''), opts)
    expect((await start(via)).error).toContain(reason)
    expect(ran).toBe(false)
    waker.stop()
  })

  it.skipIf(process.platform !== 'darwin')('只列主人已经启用的 Agent', async () => {
    const { waker } = setup(async () => '', { enabled: ['claude', 'codex', 'antigravity'], orca: '' })
    expect(await waker.available()).toEqual([{ via: 'codex' }, { via: 'claude', missing: '要先装 Orca' }])
  })

  it('在别处关掉了：清掉这台电脑上的设置', async () => {
    const { waker, start, revoke } = setup(async () => '已发送')
    await start('codex')
    revoke()
    while (waker.state()) await new Promise((r) => setTimeout(r, 10))
  })
})
