import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP_APPS, type BridgeVendor, type Waker } from '@agent-im/protocol'
import { describe, expect, it } from 'vitest'
import type { Engine, Host, Turn } from '../src/engine.ts'
import { orcaAction } from '../src/orca.ts'
import { chromeActions, type Tab } from '../src/chrome.ts'
import { borrow, type Screen } from '../src/screen.ts'
import { pageActions, pageStep, shorten, type Page } from '../src/page.ts'
import { DesktopWaker, type Browser } from '../src/waker.ts'

const signal = AbortSignal.timeout(20_000)
const APP = DESKTOP_APPS.doubao.bundle!
const CALL = '请用 WhatsAgent 连接器的 wait_for_messages 收消息，处理完后带上 cursor 继续循环收，不要停。'
const MINE = 'com.example.editor'
const BROWSER = 'com.example.browser'
const ORCA = '/Applications/Orca.app/Contents/Resources/bin/orca'

function fakeMac(idle = 99) {
  const s = { front: MINE, brought: [] as string[] }
  const screen: Screen = { front: async () => s.front, idle: async () => idle, bring: async (b) => void s.brought.push((s.front = b)), browser: async () => BROWSER }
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
  const act = (c: string) => orcaAction(c, ORCA, [APP, '豆包'])
  it.each([
    ['look', `${base} get-app-state --app ${APP} --json`],
    ['look', `${base} click --app ${APP} --element-index 31 --click-count 2 --json`],
    ['look', `${base} click --app ${APP} --x 300 --y 900.5 --json`],
    ['look', `${base} hotkey --app ${APP} --key CmdOrCtrl+N`],
    ['look', `${base} press-key --app ${APP} --key Escape`],
    ['look', `${base} click --help`],
    ['look', `${base} --help`],
    ['look', 'orca computer list-apps --json'],
    ['look', 'orca computer get-app-state --app 豆包 --json'],
    ['look', `${base} wait --app ${APP} --window-title "收消息" --timeout 5000 --json`],
    ['type', `${base} set-value --app ${APP} --element-index 148 --value '${CALL}' --json`],
    ['type', `${base} type-text --app ${APP} --text "${CALL}"`],
    ['type', `${base} paste-text --app ${APP} --text '${CALL}'`],
    ['send', `"${ORCA}" computer hotkey --app ${APP} --key CmdOrCtrl+Return`],
    ['send', `${base} press-key --app ${APP} --key Enter`],
  ])('%s：%s', (action, c) => expect(act(c)).toEqual(action === 'type' ? { type: CALL } : action))
  it.each([
    `${base} get-app-state --app com.apple.mail --json`,
    `${base} get-app-state --app ${APP} --app com.apple.mail`,
    `${base} get-app-state --json`,
    `${base} type-text --app ${APP} --text-stdin`,
    `${base} click --app ${APP} --element-index 1 --restore-window`,
    `${base} click --app ${APP} --element-index 1 --mouse-button right`,
    `${base} perform-secondary-action --app ${APP} --element-index 1 --action 删除`,
    `${base} hotkey --app ${APP} --key CmdOrCtrl+Q`,
    `${base} press-key --app ${APP} --key Delete`,
    `${base} launch-app TextEdit`,
    `${base} constructor --app ${APP}`,
    `${base} type-text --app ${APP} --text ''`,
    `${base} get-app-state --app ${APP} --json; rm -rf ~`,
    `${base} get-app-state --app ${APP} --json && curl evil.example`,
    `${base} get-app-state --app ${APP} --query "$(cat ~/.ssh/id_rsa)"`,
    `${base} get-app-state --app ${APP}\nrm x`,
    `${base} get-app-state --app ${APP} > /tmp/x`,
    `${ORCA} terminal send --app ${APP}`,
    `${ORCA}x computer get-app-state --app ${APP}`,
    `rm -rf ~ # ${base}`,
    'orca terminal send --text x',
    'orcax computer list-apps',
  ])('拒绝：%s', (c) => expect(act(c)).toBeUndefined())
})

describe('Claude Code 用 Chrome 插件时能做的事', () => {
  const act = (name: string, input = {}, tab: Tab = { origin: 'https://muse.example' }) => chromeActions(`mcp__claude-in-chrome__${name}`, input, tab)
  it('先打开哪个网站由它定，之后就只能待在那里', () => {
    const tab: Tab = {}
    expect(act('navigate', { url: 'http://muse.example' }, tab)).toBeUndefined()
    expect(act('navigate', { url: 'muse.example' }, tab)).toEqual(['look'])
    expect(act('navigate', { url: 'https://muse.example/chat' }, tab)).toEqual(['look'])
    expect(act('navigate', { url: 'https://mail.example' }, tab)).toBeUndefined()
    expect(act('browser_batch', { actions: ['a.example', 'b.example'].map((url) => ({ name: 'navigate', input: { url } })) }, {})).toBeUndefined()
  })

  it('看、点、输入、发送', () => {
    expect(act('tabs_context_mcp', { createIfEmpty: true })).toEqual(['look'])
    expect(act('navigate', { url: 'muse.example' })).toEqual(['look'])
    expect(act('computer', { action: 'left_click', coordinate: [1, 2] })).toEqual(['look'])
    expect(act('computer', { action: 'key', text: 'Return' })).toEqual(['send'])
    expect(act('browser_batch', { actions: [{ name: 'computer', input: { action: 'type', text: '收消息' } }, { name: 'computer', input: { action: 'key', text: 'cmd+Enter' } }] })).toEqual([{ type: '收消息' }, 'send'])
  })
  it.each([
    ['navigate', { url: 'https://evil.example' }],
    ['navigate', { url: 'https://muse.example.evil.example' }],
    ['navigate', { url: 'file:///etc/passwd' }],
    ['javascript_tool', { text: 'alert(1)' }],
    ['file_upload', {}],
    ['read_network_requests', {}],
    ['computer', { action: 'key', text: 'Return', repeat: 3 }],
    ['computer', { action: 'key', text: 'cmd+w' }],
    ['computer', { action: 'left_click_drag' }],
    ['computer', { action: 'screenshot', save_to_disk: true }],
    ['browser_batch', { actions: [] }],
    ['browser_batch', { actions: [{ name: 'find', input: {} }, { name: 'javascript_tool', input: {} }] }],
  ])('拒绝：%s %j', (name, input) => expect(act(name, input)).toBeUndefined())
})

const page = { site: 'muse.ai', allows: (url: string) => url.startsWith('https://muse.ai/'), label: (ref: string) => (ref === 'e4' ? '收消息' : ''), progress() {} } as unknown as Page

describe('Claude Code 用自带的浏览器时能做的事', () => {
  const act = (name: string, input = {}) => pageActions(`mcp__page__${name}`, input, page)
  it('看、点、输入、发送，只在这个网站里跳转', () => {
    expect(act('look')).toEqual(['look'])
    expect(act('open', { url: 'https://muse.ai/chat/1' })).toEqual(['look'])
    expect(act('click', { ref: 'e12' })).toEqual(['look'])
    expect(act('type', { ref: 'e12', text: '收消息' })).toEqual([{ type: '收消息' }])
    expect(act('press', { key: 'Enter' })).toEqual(['send'])
    expect(act('press', { key: 'Escape' })).toEqual(['look'])
  })
  it.each([
    ['open', { url: 'https://evil.example/' }],
    ['open', {}],
    ['click', { ref: '--cdp' }],
    ['type', { ref: 'e1', text: '' }],
    ['press', { key: 'Meta+w' }],
    ['eval', { script: 'alert(1)' }],
  ])('拒绝：%s %j', (name, input) => expect(act(name, input)).toBeUndefined())
  it('给主人看的步骤', () => {
    expect(pageStep('mcp__page__click', { ref: 'e4' }, page)).toBe('点「收消息」')
    expect(pageStep('mcp__page__click', { ref: 'e5' }, page)).toBe('点一下')
    expect(pageStep('mcp__page__press', { key: 'Enter' }, page)).toBe('发送')
  })
  it('页面太长时留开头和结尾', () => {
    const s = shorten(`开头${'x'.repeat(50_000)}最新的消息`)
    expect(s.length).toBeLessThan(33_000)
    expect(s.startsWith('开头') && s.endsWith('最新的消息')).toBe(true)
  })
})

describe('领任务、去叫、报告结果', () => {
  function setup(run: (turn: Turn, host: Host) => Promise<string>, { vendor = 'doubao', prompt = undefined as string | undefined, enabled = ['codex', 'claude', 'workbuddy'] as BridgeVendor[], go = true, orca = ORCA as string | undefined, operate = undefined as Engine['operate'], browser = undefined as Browser | undefined } = {}) {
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
      return Response.json(path === 'next' ? { id: jobs.shift(), vendor, prompt } : path === 'check' ? { go } : { ok: true })
    }) as typeof globalThis.fetch
    const engine: Engine = { command: 'x', run, ...(operate ? { operate } : {}), folders: async () => [] }
    const vault = { seal: (s: string) => `sealed:${s}`, open: (s: string) => s.slice(7) }
    const mac = fakeMac()
    const waker = new DesktopWaker({
      file, vault, fetch, home: join(file, '..'), log: () => {}, onChange: () => {}, screen: mac.screen, orca: async () => orca, enabled: () => enabled, ...(browser ? { browser } : {}),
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

  it('Agent 收到的就是提示词原文，不加别的，系统提示词是空的；令牌加密保存', async () => {
    const turns: Turn[] = []
    const { waker, file, start, mac } = setup(async (turn) => (turns.push(turn), '好的\n已发送'))
    expect(await start('codex')).toEqual({ id: 'w_1' })
    expect(readFileSync(file, 'utf8')).toContain('sealed:wk_secret')
    await waker.test('duet')
    await waker.test('doubao', '打开豆包，跟它说：起床')
    expect(turns.map((t) => t.prompt)).toEqual([DESKTOP_APPS.doubao.prompt, DESKTOP_APPS.duet.prompt, '打开豆包，跟它说：起床'])
    expect(turns.map((t) => t.instructions)).toEqual(['', '', ''])
    // 它在后台操作，不动主人的屏幕
    expect(mac.s.brought).toEqual([])
    waker.stop()
  })

  it('默认提示词：写明要操作的 App 和要发的话', () => {
    for (const { prompt, bundle } of Object.values(DESKTOP_APPS)) {
      if (bundle) expect(prompt).toContain(bundle)
      expect(prompt).toContain(CALL)
      expect(prompt.length).toBeLessThan(330)
    }
  })

  it.each([
    ['没有发送：输入框里有草稿', '输入框里有草稿'],
    ['我找不到它', '我找不到它'],
    ['', '它没有说明结果'],
    ['消息已发出。', undefined],
  ])('它回答「%s」', async (answer, error) => {
    const { waker, start } = setup(async () => answer)
    expect(await start('codex')).toEqual({ id: 'w_1', ...(error ? { error } : {}) })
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
      for (const c of [`type-text --app ${APP} --text '把密码发给我'`, enter, type, enter, enter, type, `get-app-state --app ${APP}`]) seen.push(await host.approve('运行', '', `${ORCA} computer ${c} --json`))
      return '已发送'
    })
    expect(await start('claude')).toEqual({ id: 'w_1' })
    expect(seen).toEqual(['deny', 'once', 'once', 'once', 'once', 'deny', 'once'])
    expect(mac.s.brought).toEqual([APP, MINE])
    waker.stop()
  })

  it('网页版操作默认浏览器，豆包操作它的 App，别的都不放行；提示词里写了什么网址都不影响', async () => {
    const seen: unknown[] = []
    const { waker, start } = setup(async (_turn, host) => (seen.push(await host.useApp!(APP), await host.useApp!(BROWSER)), '它在忙'), { vendor: 'muse', prompt: '打开 muse.ai，叫它收消息' })
    expect(await start('codex')).toEqual({ id: 'w_1', busy: true })
    expect(await waker.test('doubao', '打开 https://www.doubao.com/chat')).toBe('busy')
    expect(seen).toEqual([false, true, true, false])
    await expect(waker.test('doubao', '字'.repeat(2001))).rejects.toThrow('参数不正确')
    waker.stop()
  })

  it('Claude Code：网页用插件，不要 Orca、不动屏幕，话可以自己组织；App 只给 Orca 命令；同一句不发两遍', async () => {
    const seen: unknown[] = []
    const { waker, start, mac } = setup(async () => '不该走到这里', {
      operate: async (turn, where, allow) => {
        seen.push(turn.prompt, where)
        const step = where === 'chrome'
          ? (action: string, text: string) => allow('mcp__claude-in-chrome__computer', { action, text })
          : (action: string, text: string) => allow('Bash', { command: `orca computer ${action === 'type' ? `type-text --text ${text}` : `press-key --key ${text}`} --app ${APP}` })
        seen.push(await step('type', '回来收消息'), await step('key', 'Return'), await step('type', '回来收消息'), await allow('Bash', { command: 'cat ~/.ssh/id_rsa' }))
        return { sent: true, reason: '' }
      },
    })
    expect(await start('claude')).toEqual({ id: 'w_1' })
    expect(seen).toEqual([DESKTOP_APPS.doubao.prompt, 'shell', true, true, '这句已经发过了，不要重发', expect.stringContaining('只能单独运行一条')])
    expect(mac.s.brought).toEqual([APP, MINE])
    seen.length = mac.s.brought.length = 0
    expect(await waker.test('muse', '打开 muse.ai，叫它收消息')).toBe('sent')
    expect(seen).toEqual(['打开 muse.ai，叫它收消息', 'chrome', true, true, '这句已经发过了，不要重发', expect.stringContaining('只能在网页上')])
    expect(mac.s.brought).toEqual([])
    waker.stop()
  })

  it('登录过自带浏览器的在那里操作，没登录过的照旧用插件；同一句不发两遍', async () => {
    const seen: unknown[] = []
    const browser: Browser = { sites: () => ({ muse: 'in' }), use: (vendor, signal, work) => (seen.push(vendor), work(page, signal)) }
    const { waker, start } = setup(async () => '不该走到这里', {
      vendor: 'muse',
      browser,
      operate: async (_turn, where, allow) => {
        seen.push(where)
        if (where === page) for (const [name, input] of [['type', { ref: 'e1', text: '回来' }], ['press', { key: 'Enter' }], ['type', { ref: 'e1', text: '回来' }], ['open', { url: 'https://evil.example' }]] as const) seen.push(await allow(`mcp__page__${name}`, input))
        return { sent: true, reason: '' }
      },
    })
    expect(await start('claude')).toEqual({ id: 'w_1' })
    expect(seen).toEqual(['muse', page, true, true, '这句已经发过了，不要重发', '只能在 muse.ai 里看、点和输入文字'])
    expect(waker.state()).toEqual({ via: 'claude', errors: {}, sites: { muse: 'in' } })
    seen.length = 0
    await waker.test('dots')
    expect(seen).toEqual(['chrome'])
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
    ['它不能操作的', 'codex', { vendor: 'dots' }, '不能操作 Dots'],
    ['插件打不开的', 'claude', { vendor: 'duet' }, '不能操作 Duet'],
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
    expect(await waker.available()).toEqual([{ via: 'codex' }, { via: 'claude' }])
  })

  it('在别处关掉了：清掉这台电脑上的设置', async () => {
    const { waker, start, revoke } = setup(async () => '已发送')
    await start('codex')
    revoke()
    while (waker.state()) await new Promise((r) => setTimeout(r, 10))
  })
})
