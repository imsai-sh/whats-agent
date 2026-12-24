import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Host, Turn } from '../src/engine.ts'
import { open, Refused, seal, type Remote } from '../src/workbuddy/channel.ts'
import { workbuddy } from '../src/workbuddy/index.ts'
import { Ipc, proof } from '../src/workbuddy/ipc.ts'

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wb-')))
  vi.stubEnv('WORKBUDDY_CONFIG_DIR', join(root, 'config'))
})
afterEach(() => vi.unstubAllEnvs())

/** 假的桌面版：每查一次进度，就往后走一步 */
function desktop(rounds: { state?: string; content?: object[]; pending?: object }[], known: Record<string, object> = {}, sandbox = true) {
  const calls: [string, ...any[]][] = []
  let key = ''
  let at = -1
  const remote: Remote = {
    async call(method, args, signal) {
      signal.throwIfAborted()
      const name = method.replace('wb:conversations:', '')
      if (name !== 'requests' && name !== 'getPendingInfo') calls.push([name, ...args])
      switch (name) {
        case 'create':
          return { info: { id: 'new' }, configManager: { useSandboxCLI: sandbox } }
        case 'get':
          if (!known[args[0] as string]) throw new Refused('没有这个会话')
          return known[args[0] as string]
        case 'sendPrompt':
          key = (args[2] as { clientRequestId: string }).clientRequestId
          return
        case 'getPendingInfo':
          at = Math.min(at + 1, rounds.length - 1)
          return rounds[at]!.pending
        case 'requests':
          return { items: [{ clientRequestId: 'older', state: 'completed', assistantMessage: { content: [{ type: 'text', text: '上一轮的回答' }] } }, { clientRequestId: key, state: rounds[at]!.state ?? 'streaming', assistantMessage: { content: rounds[at]!.content } }] }
      }
    },
    close: () => calls.push(['close']),
  }
  return { remote, calls }
}

function go(d: { remote: Remote }, more: Partial<Turn> = {}, host: Partial<Host> = {}) {
  const steps: string[] = []
  const answer = workbuddy(() => d.remote, 5).run(
    { prompt: '干活', instructions: '规矩', cwd: root, signal: new AbortController().signal, ...more },
    { session: () => {}, step: (s) => steps.push(`${s.status} ${s.label}`), approve: async () => 'deny', ask: async () => undefined, ...host },
  )
  return { answer, steps }
}

const tool = (id: string, status: string, more: object) => ({ type: 'tool', toolCallId: id, status, ...more })

it('新会话打开沙箱，进度只在变化时更新，回答取最后一段', async () => {
  const ls = tool('1', 'completed', { kind: 'execute', title: '`npm test`' })
  const d = desktop([
    { content: [{ type: 'text', text: '我先看看' }, tool('1', 'pending', { kind: 'execute', title: '`npm test`' })] },
    { content: [ls, tool('2', 'pending', { title: 'Write /半截', summary: '/半截' }), tool('3', 'completed', { kind: 'edit', title: 'Write', locations: [{ path: join(root, 'config/user-123/MEMORY.md') }] })] },
    { state: 'completed', content: [{ type: 'text', text: '我先看看' }, ls, tool('2', 'completed', { kind: 'edit', title: 'Write', locations: [{ path: join(root, 'a.txt') }] }), { type: 'text', text: '做完了' }] },
  ])
  const said = new Set<string>()
  const r = go(d, {}, { say: (text) => said.add(text) })
  expect(await r.answer).toBe('做完了')
  expect([...said]).toEqual(['我先看看'])
  // 它自己的记忆文件不显示，路径里有账号编号
  expect(r.steps).toEqual(['running 运行 npm test', 'done 运行 npm test', 'done 修改 a.txt'])
  expect(d.calls[0]).toEqual(['create', { cwd: root, title: 'WhatsAgent', permissionMode: 'bypassPermissions', useSandboxCLI: true }])
  expect(d.calls.find(([m]) => m === 'sendPrompt')![2][0].text).toMatch(/^<规则>\n规矩\n[\s\S]+AskUserQuestion[\s\S]+<\/规则>\n\n干活$/)
  expect(d.calls.at(-1)).toEqual(['close'])
})

it('接着之前的会话，权限不对就切过来；这次要沙箱而它没有的才新建；打不开沙箱就不开始', async () => {
  const done = [{ state: 'completed', content: [{ type: 'text', text: '好' }] }]
  const at = (configManager: object, info = {}) => ({ old: { info: { id: 'old', ...info }, configManager } })
  const used = async (known: Record<string, object>, full = false) => {
    const d = desktop(done, known)
    await go(d, { sessionId: 'old', full }).answer
    return d.calls.map(([m, id, mode]) => (m === 'create' ? m : m === 'configSetPermissionMode' ? `${id} 改成 ${mode}` : `${m} ${id ?? ''}`.trim()))
  }
  expect(await used(at({ useSandboxCLI: true, permissionMode: 'bypassPermissions' }))).toEqual(['get old', 'sendPrompt old', 'close'])
  expect(await used(at({ useSandboxCLI: true, permissionMode: 'fullAccess' }))).toEqual(['get old', 'old 改成 bypassPermissions', 'sendPrompt old', 'close'])
  for (const known of [{}, at({}), at({ useSandboxCLI: true }, { lifecycle: 'archived' })]) expect(await used(known)).toEqual(['get old', 'create', 'sendPrompt new', 'close'])

  // 完全访问：新会话不开沙箱，也不要求它先问。以前沙箱里的会话接着用，上下文还在
  for (const useSandboxCLI of [true, false]) {
    expect(await used(at({ useSandboxCLI, permissionMode: 'fullAccess' }), true)).toEqual(['get old', 'sendPrompt old', 'close'])
    expect(await used(at({ useSandboxCLI, permissionMode: 'bypassPermissions' }), true)).toEqual(['get old', 'old 改成 fullAccess', 'sendPrompt old', 'close'])
  }
  expect(await used({}, true)).toEqual(['get old', 'create', 'sendPrompt new', 'close'])
  const open = desktop(done, {}, false)
  await go(open, { full: true }).answer
  expect(open.calls[0]).toEqual(['create', { cwd: root, title: 'WhatsAgent', permissionMode: 'fullAccess', useSandboxCLI: false }])
  expect(open.calls.find(([m]) => m === 'sendPrompt')![2][0].text).toContain('从现在起作废')

  const d = desktop(done, {}, false)
  await expect(go(d).answer).rejects.toThrow('没有打开沙箱')
  expect(d.calls.map(([m]) => m)).toEqual(['create', 'close'])
})

it('提问和审批交给主人：选了什么就回什么，只允许这一次，没答就是拒绝', async () => {
  const question = { id: 'q', category: 'question', questions: [{ id: 'q_0', question: '红色还是蓝色？', options: [{ label: '红色' }, { label: '蓝色' }] }] }
  const permission = { id: 'a', category: 'question', questions: [{ id: 'q_0', question: '运行 npm i -g x？', options: [{ label: '允许' }, { label: '拒绝' }] }] }
  const approval = { id: 'p', title: '运行 git push', options: [{ optionId: 'allow_always' }, { optionId: 'allow_once' }, { optionId: 'reject' }] }
  const asked: string[] = []
  const reply = async (pending: object, host: Partial<Host>, full = false) => {
    const d = desktop([{ pending }, { pending }, { state: 'completed', content: [{ type: 'text', text: '好' }] }])
    await go(d, { full }, host).answer
    return d.calls.filter(([m]) => m.endsWith('Pending'))
  }
  expect(await reply(question, { ask: async (q) => (asked.push(q.title), '1') })).toEqual([['resolvePending', 'new', 'q', { optionId: 'allow', answers: { q_0: '蓝色' } }]])
  expect(await reply(permission, { approve: async (t) => (asked.push(t), 'task') })).toEqual([['resolvePending', 'new', 'a', { optionId: 'allow', answers: { q_0: '允许' } }]])
  expect(await reply(permission, {})).toEqual([['resolvePending', 'new', 'a', { optionId: 'allow', answers: { q_0: '拒绝' } }]])
  expect(await reply(question, {})).toEqual([['rejectPending', 'new', 'q']])
  expect(await reply(approval, { approve: async (t) => (asked.push(t), 'once') })).toEqual([['resolvePending', 'new', 'p', { optionId: 'allow_once' }]])
  expect(await reply(approval, {})).toEqual([['rejectPending', 'new', 'p']])
  // 完全访问：审批不打扰主人，选择题还是问
  expect(await reply(approval, {}, true)).toEqual([['resolvePending', 'new', 'p', { optionId: 'allow_once' }]])
  expect(await reply(question, {}, true)).toEqual([['rejectPending', 'new', 'q']])
  expect(asked).toEqual(['红色还是蓝色？', '运行 npm i -g x？', '允许 WorkBuddy 继续：运行 git push？'])
})

it('主人点停止时，桌面版里也停下来；桌面版里停了或失败了都说清楚', async () => {
  const d = desktop([{ content: [] }])
  const stop = new AbortController()
  const r = go(d, { signal: stop.signal })
  await vi.waitFor(() => expect(d.calls.map(([m]) => m)).toContain('sendPrompt'))
  stop.abort(new Error('停'))
  await expect(r.answer).rejects.toThrow('停')
  expect(d.calls.slice(-2)).toEqual([['cancel', 'new'], ['close']])
  await expect(go(desktop([{ state: 'cancelled' }])).answer).rejects.toThrow('在 WorkBuddy 里被停止了')
  await expect(go(desktop([{ state: 'failed' }])).answer).rejects.toThrow('没能做完')
})

it('加密信封：长内容分片，改过一个字就打不开', () => {
  const key = () => randomBytes(32).toString('base64')
  const keys = { keyVersion: 1, encryptionKeys: { 'executor:me': key(), 'reply:#u': key() }, signingKeys: { 'executor:me': key(), 'reply:#u': key() } }
  const payload = { text: '长'.repeat(20_000) }
  const parts = seal(payload, keys, 'executor:me', 'phone')
  expect(parts.length).toBe(4)
  expect(JSON.parse(Buffer.concat(parts.map((p) => open(p, keys, 'executor:me'))).toString())).toEqual(payload)
  // 临时的回复频道共用一把钥匙
  expect(open(seal('好', keys, 'reply:abc#u', 'pc')[0]!, keys, 'reply:abc#u').toString()).toBe('"好"')
  expect(() => open({ ...parts[0]!, partIndex: 1 }, keys, 'executor:me')).toThrow('签名不对')
  expect(() => open(parts[0]!, keys, 'reply:abc#u')).toThrow('签名不对')
  expect(() => seal('好', keys, 'user:u', 'phone')).toThrow('没有给这个频道的权限')
})

it.skipIf(process.platform === 'win32')('本机通道：双方都要证明有票据，假冒的 WorkBuddy 会被识破', async () => {
  const endpoint = join(root, 's')
  mkdirSync(join(root, 'config/wbipc'), { recursive: true })
  writeFileSync(join(root, 'config/wbipc/endpoint.json'), JSON.stringify({ endpoint, ticket: '票据' }))
  const serve = async (ticket: string): Promise<Server> => {
    const server = createServer((socket) => {
      const send = (m: object) => socket.write(JSON.stringify(m) + '\n')
      let nonce = ''
      createInterface({ input: socket }).on('line', (line) => {
        const m = JSON.parse(line)
        if (m.type === 'session_hello') {
          nonce = m.client_nonce
          expect(m.ticket_id).toBe(createHash('sha256').update('票据').digest('hex').slice(0, 16))
          send({ type: 'session_challenge', server_nonce: 'n', server_proof: proof(ticket, 'wbipc-s', endpoint, nonce, 'n') })
        } else if (m.type === 'session_prove') send({ type: m.client_proof === proof('票据', 'wbipc-c', endpoint, nonce, 'n') ? 'session_hello_ack' : 'error' })
        else if (m.method === 'broker/GetPipe') send({ id: m.id, result: { channel: 'c1' } })
        else if (m.params.path === '/ok') send({ id: m.id, result: { status: 200, body_b64: Buffer.from('{"code":0,"data":{"a":1}}').toString('base64') } })
        else send({ id: m.id, result: { status: 401 } })
      })
    })
    await new Promise<void>((r) => server.listen(endpoint, r))
    return server
  }
  const signal = AbortSignal.timeout(5000)
  await expect(Ipc.connect(signal)).rejects.toThrow('没有打开')
  const real = await serve('票据')
  const ipc = await Ipc.connect(signal)
  expect(await ipc.fetch('GET', '/ok', undefined, signal)).toEqual({ a: 1 })
  await expect(ipc.fetch('GET', '/no', undefined, signal)).rejects.toThrow('还没登录')
  ipc.close()
  await new Promise((r) => real.close(r))
  const fake = await serve('假的')
  await expect(Ipc.connect(signal)).rejects.toThrow('没能和 WorkBuddy 建立连接')
  fake.close()
})
