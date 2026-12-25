import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DENIED, failure, firstLine, type Engine, type Host } from './engine.ts'
import { isOwnCopy, isReadOnly } from './commands.ts'
import { inside, shown } from './paths.ts'
import { CLIENT, Rpc, RpcError, type Peer, type Program } from './rpc.ts'

/**
 * 说 ACP（Agent Client Protocol，https://agentclientprotocol.com）的 Agent 都走这里，
 * 多支持一家只要在下面加一项。
 */
interface AcpAgent extends Program {
  /** 没登录时让主人去做什么 */
  login: string
  /** 只有它自己知道的注意事项，写进提示词 */
  tip?: string
  /** 完全访问时换成这样启动 */
  full: Partial<Pick<Program, 'args' | 'env'>>
  /** 每次启动前现算的参数 */
  extra?(): Promise<string[]>
  /** 它在自己的沙箱里跑命令，只有要出沙箱时才需要问主人 */
  sandboxed?(input: Input): boolean
}

type Input = Record<string, any>

export const antigravity = acp({
  command: 'agy',
  product: 'Antigravity',
  args: ['acp', '--sandbox'],
  full: { args: ['acp', '--dangerously-skip-permissions'] },
  login: '在终端里运行 agy login 登录',
  tip: '沙箱不让写 .git，所以 git clone、建分支、提交这几种命令直接设 BypassSandbox 运行，不用先在沙箱里试。其他命令都在沙箱里运行，git status 这类只读的也是。',
  // 沙箱目前只在 Mac 上验证过
  sandboxed: (input) => process.platform === 'darwin' && !input.BypassSandbox,
})

export const dsh = acp({
  command: 'dsh',
  product: 'DeepSeek Harness',
  args: ['acp'],
  // 它只在要出沙箱时来问。这里写死，不受主人平时更宽松的设置影响
  env: { DSH_PERMISSION_MODE: 'workspace-write' },
  full: { env: { DSH_PERMISSION_MODE: 'danger-full-access' } },
  login: '在终端里运行 dsh web，配好模型账号',
  extra: dshModels,
})

/**
 * DeepSeek Harness 的每种界面各有一份配置，主人在网页版里加的模型线路、选的默认模型，ACP 看不到。
 * 把这两类抄成一份补丁带上，其他的不带，也不改主人的配置。密钥不在里面，它自己另外存着。
 */
async function dshModels(): Promise<string[]> {
  const web = await readFile(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles/web/cordis.patch.yml'), 'utf8').catch(() => '')
  const patch = dshModelPatch(web)
  if (!patch) return []
  const file = join(homedir(), '.agent-im', 'dsh-models.yml')
  await mkdir(dirname(file), { recursive: true })
  // 有人会把密钥直接写进配置，所以只给自己看。先写好再换上去，同时启动的另一个不会读到一半
  await writeFile(`${file}.${process.pid}`, patch, { mode: 0o600 })
  await rename(`${file}.${process.pid}`, file)
  return ['--patch', file]
}

/** 配置是一个 YAML 列表，每项从行首的「- 」开始。只认官方插件：主人另装的 ACP 里没有，带上会启动不了 */
export function dshModelPatch(web: string): string {
  // 顶层的字段缩进两格，紧跟「- 」的那个除外
  const field = (entry: string, key: string) => entry.match(new RegExp(`^(?:- |  )${key}:\\s*["']?([^"'\\s]+)`, 'm'))?.[1]
  const entries = web
    .split(/^(?=- )/m)
    .filter((entry) => /^(llm-.+|agent-default-model)$/.test(field(entry, 'id') ?? '') && (field(entry, 'name') ?? '@deepseek-ai/').startsWith('@deepseek-ai/'))
  // ACP 不看默认模型，用的是它自己配置里写死的那个，所以再填给它
  const [provider, model] = ['provider', 'model'].map((key) => entries.find((e) => field(e, 'id') === 'agent-default-model')?.match(new RegExp(`^    ${key}: *\\S.*$`, 'm'))?.[0])
  if (provider && model) entries.push(`- id: acp\n  config:\n${provider}\n${model}\n`)
  return entries.map((e) => e.replace(/\n*$/, '\n')).join('')
}

export interface Call {
  toolCallId: string
  title?: string
  kind?: string
  status?: string
  rawInput?: Input
  rawOutput?: unknown
  content?: { type: string; content?: { type: string; text?: string } }[]
  locations?: { path: string }[]
}

function acp(agent: AcpAgent): Engine {
  const start = async (cwd: string, full = false, peer?: Peer) => {
    const program = full ? { ...agent, ...agent.full } : agent
    return Rpc.open({ ...program, args: [...program.args, ...((await agent.extra?.()) ?? [])] }, cwd, peer)
  }
  const open = async (rpc: Rpc) => {
    await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: CLIENT })
  }
  return {
    command: agent.command,

    async run(turn, host) {
      const calls = new Map<string, Call>()
      const merge = (update: Call) => {
        const known = Object.entries(update).filter(([, v]) => v !== undefined && v !== null)
        const call = { ...calls.get(update.toolCallId), ...Object.fromEntries(known) } as Call
        calls.set(call.toolCallId, call)
        return call
      }
      // 回答是最后一段话：中间穿插的说明已经显示成进度了
      let answer = ''
      let speaking: string | undefined
      let sessionId = ''
      let kept = false

      const rpc = await start(turn.cwd, turn.full, {
        notify(method, params) {
          if (method !== 'session/update') return
          const { update } = params
          // 模型有了回应才记住这个会话。会话会一直用开始时的模型：没配好就失败的留着，主人配好以后还是用不了
          if (!kept && sessionId && /^(agent_|tool_call)/.test(update.sessionUpdate)) {
            kept = true
            host.session(sessionId)
          }
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            const id = update.messageId ?? ''
            if (speaking !== id) answer = ''
            speaking = id
            answer += update.content.text
          } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            // 后面还有动作，说明这句不是最后的回答
            if (speaking !== undefined && answer) host.say?.(answer)
            speaking = undefined
            const step = toStep(merge(update), turn.cwd)
            if (step) host.step(step)
          }
        },
        async request(method, params) {
          if (method !== 'session/request_permission') throw new Error(`WhatsAgent 不支持 ${method}`)
          const call = merge(params.toolCall)
          const ok = turn.full || isAllowed(call, turn.cwd, agent.sandboxed) || (await ask(host, call, turn.cwd))
          // 有的 Agent 被拒绝后不再说话，这时用这句当回答
          if (!ok) answer = `没有做「${label(call, turn.cwd)}」，因为你拒绝了。`
          const option = params.options.find((o: { kind: string }) => o.kind === (ok ? 'allow_once' : 'reject_once'))
          return { outcome: turn.signal.aborted || !option ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: option.optionId } }
        },
      })
      return rpc.run(
        turn.signal,
        async () => {
          try {
            await open(rpc)
            const where = { cwd: turn.cwd, mcpServers: [] }
            // 之前的上下文被清理了就从头开始，聊天记录里有背景
            const resumed = turn.sessionId ? await rpc.request('session/resume', { ...where, sessionId: turn.sessionId }).then((s) => ({ ...s, sessionId: turn.sessionId }), () => undefined) : undefined
            const session = resumed ?? (await rpc.request('session/new', where))
            sessionId = session.sessionId
            // 每一步都先来问我们，由上面的规则决定要不要打扰主人
            const { currentModeId, availableModes = [] } = session.modes ?? {}
            if (currentModeId !== 'default' && availableModes.some((m: { id: string }) => m.id === 'default')) await rpc.request('session/set_mode', { sessionId, modeId: 'default' })
            // 没有规则的（守护 Agent）原样发，不加别的
            const rules = turn.instructions && [turn.instructions, ...(turn.full ? [] : [agent.tip, `被拒绝时：${DENIED}`])].filter(Boolean).join('\n')
            const { stopReason } = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: rules ? `<规则>\n${rules}\n</规则>\n\n${turn.prompt}` : turn.prompt }] })
            if (stopReason === 'refusal') throw new Error('它拒绝回答这个问题')
            return answer
          } catch (e) {
            throw e instanceof RpcError && e.code === -32000 ? new Error(`${agent.product} 还没登录，请先${agent.login}`) : e
          }
        },
        () => (sessionId ? rpc.notify('session/cancel', { sessionId }) : rpc.kill()),
      )
    },

    async folders() {
      const rpc = await start(homedir())
      return rpc.run(AbortSignal.timeout(15_000), async () => {
        await open(rpc)
        const { sessions } = await rpc.request('session/list', {})
        return sessions.map((s: { cwd: string; updatedAt?: string }) => ({ dir: s.cwd, at: Date.parse(s.updatedAt ?? '') || 0 }))
      })
    },
  }
}

async function ask(host: Host, call: Call, cwd: string): Promise<boolean> {
  const what = label(call, cwd)
  const input = call.rawInput ?? {}
  const detail = [input.justification, commandOf(input) ?? JSON.stringify(input, null, 2)].filter(Boolean).join('\n\n')
  return (await host.approve(`允许${/^[a-z]/i.test(what) ? ' ' : ''}${what}？`, detail, commandOf(input))) !== 'deny'
}

/** 不用问主人的：看文件、改自己文件夹里的东西、在沙箱里跑命令、把项目克隆到自己文件夹 */
export function isAllowed(call: Call, home: string, sandboxed?: (input: Input) => boolean): boolean {
  const input = call.rawInput ?? {}
  switch (kindOf(call)) {
    case 'read':
    case 'search':
    case 'think':
      return true
    case 'edit': {
      const paths = pathsOf(call)
      // 没有 sandboxed 的只在要出界时才来问，所以一律问主人。.git 里的钩子会在沙箱外执行，也要问
      return !!sandboxed && paths.length > 0 && paths.every((p) => inside(home, p) && !/[\\/]\.git([\\/]|$)/.test(p))
    }
    case 'execute': {
      const command = commandOf(input) ?? ''
      return !!sandboxed?.(input) || isReadOnly(command) || isOwnCopy(command, home, input.Cwd ?? input.cwd)
    }
  }
  return false
}

// 没写明类别的，按工具名归类
const TOOLS: Record<string, string> = { bash: 'execute', write: 'edit', edit: 'edit', read: 'read', glob: 'search', grep: 'search', web_fetch: 'fetch' }
const kindOf = (c: Call) => (c.kind && c.kind !== 'other' ? c.kind : TOOLS[c.title ?? ''])
const commandOf = (input: Input): string | undefined => input.command ?? input.CommandLine
const pathsOf = (c: Call): string[] => (c.locations?.length ? c.locations.map((l) => l.path) : [c.rawInput?.file_path ?? c.rawInput?.path].filter(Boolean))

/** 用一句话说明这一步在做什么 */
export function label(call: Call, cwd: string): string {
  const input = call.rawInput ?? {}
  const command = commandOf(input)
  const files = pathsOf(call).map((p) => shown(cwd, p)).join('、')
  const title = call.title ?? '一个操作'
  switch (kindOf(call)) {
    case 'execute':
      return `运行 ${firstLine(command ?? title)}`
    case 'edit':
      return files ? `修改 ${files}` : title
    case 'delete':
      return files ? `删除 ${files}` : title
    case 'read':
      return files ? `读取 ${files}` : title
    case 'search':
      return `搜索 ${firstLine(String(input.pattern ?? input.query ?? title))}`
    case 'fetch':
      return `打开网页 ${firstLine(String(input.url ?? title))}`
  }
  return title
}

export function toStep(call: Call, cwd: string) {
  if (kindOf(call) === 'think') return
  const status = call.status === 'completed' ? ('done' as const) : call.status === 'failed' ? ('failed' as const) : ('running' as const)
  const command = commandOf(call.rawInput ?? {})
  const output = call.content?.map((c) => c.content?.text ?? '').join('\n') || (typeof call.rawOutput === 'string' ? call.rawOutput : '')
  const detail = status === 'failed' ? failure(command, output) : command
  return { id: call.toolCallId, label: label(call, cwd), status, ...(detail ? { detail } : {}) }
}
