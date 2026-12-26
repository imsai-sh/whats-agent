import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { listSessions, query, type CanUseTool, type HookCallback, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { isOwnCopy, isReadOnly } from './commands.ts'
import { askChoice, DENIED, failure, firstLine, type Engine, type Host, type Sent, type Turn } from './engine.ts'
import { childEnv, locate } from './exec.ts'
import { pageTools, type Page } from './page.ts'
import { inside, shown } from './paths.ts'

type Input = Record<string, any>

/** Claude Code 自带的沙箱：命令只能写自己的文件夹，出了沙箱才来问主人。目前只在 Mac 上验证过，其他系统逐条问 */
const SANDBOX = process.platform === 'darwin'

/** 用 root 运行时，Claude Code 不接受完全访问，只能照旧逐项请主人批准 */
const canFull = () => process.getuid?.() !== 0

/** 用本机安装的 Claude Code 干活：沿用主人的登录、配置和权限规则 */
export const claude: Engine = {
  command: 'claude',
  run,
  chat,
  operate,
  async folders() {
    return (await listSessions({ limit: 300 })).flatMap((s) => (s.cwd ? [{ dir: s.cwd, at: s.lastModified }] : []))
  },
}

async function run(turn: Turn, host: Host): Promise<string> {
  const abort = new AbortController()
  const stop = () => abort.abort()
  turn.signal.addEventListener('abort', stop, { once: true })
  let errors = ''
  // 出沙箱的命令，钩子放行后还会再问一次 canUseTool，所以记下已经放行的
  const allowed = new Set<string>()
  const attempt = async (sessionId?: string) => {
    const steps = new Map<string, { label: string; command?: string }>()
    let text = ''
    let said = ''
    const messages = query({
      prompt: turn.prompt,
      options: {
        pathToClaudeCodeExecutable: await locate('claude', 'Claude Code'),
        cwd: turn.cwd,
        env: await childEnv(),
        abortController: abort,
        settingSources: ['user', 'project', 'local'],
        systemPrompt: { type: 'preset', preset: 'claude_code', ...(turn.instructions ? { append: turn.instructions } : {}) },
        // 完全访问时，只有提问、计划和主人自己设过要问的规则还会来问
        canUseTool: permission(host, turn.cwd, allowed),
        ...(turn.full && canFull()
          ? { permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true }
          : {
              ...(SANDBOX ? { sandbox: { enabled: true, autoAllowBashIfSandboxed: true }, settingsDelivery: 'argv' as const } : {}),
              // 自己文件夹里改文件直接放行，其他操作由 canUseTool 来问主人
              permissionMode: 'acceptEdits' as const,
              // 主人平时在终端里放行过的规则，是他坐在电脑前时定的。从聊天里触发时，会改动系统的操作仍然要问一次
              hooks: { PreToolUse: [{ hooks: [check(turn.cwd, allowed)] }] },
            }),
        stderr: (s) => (errors = (errors + s).slice(-2000)),
        ...(sessionId ? { resume: sessionId } : {}),
      },
    })
    for await (const m of messages) {
      if (m.type === 'system' && m.subtype === 'init') host.session(m.session_id)
      // 子任务里的步骤不单独显示，只显示子任务本身
      else if (m.type === 'assistant' && !m.parent_tool_use_id) {
        for (const block of m.message.content) {
          if (block.type === 'text') said = block.text
          if (block.type !== 'tool_use') continue
          // 后面还有动作，说明这句不是最后的回答
          if (said) host.say?.(said)
          said = ''
          const label = describe(block.name, block.input as Input, turn.cwd)
          if (!label) continue
          const command = (block.input as Input).command as string | undefined
          steps.set(block.id, { label, ...(command ? { command } : {}) })
          host.step({ id: block.id, label, status: 'running', ...(command ? { detail: command } : {}) })
        }
      } else if (m.type === 'user' && !m.parent_tool_use_id) {
        for (const r of results(m)) {
          const step = steps.get(r.id)
          if (step) host.step({ id: r.id, label: step.label, status: r.failed ? 'failed' : 'done', ...detail(step.command, r) })
        }
      } else if (m.type === 'result') {
        if (m.subtype !== 'success') throw new Error(m.errors.join('\n') || '没有完成')
        if (m.is_error) throw new Error(m.result)
        text = m.result
      }
    }
    return text
  }
  try {
    return await attempt(turn.sessionId).catch((e: Error) => {
      // 之前的上下文被清理了：从头开始，聊天记录里有背景
      if (turn.sessionId && /No conversation found/i.test(e.message + errors)) return attempt()
      throw e
    })
  } catch (e) {
    turn.signal.throwIfAborted()
    const reason = errors.trim().split('\n').at(-1)
    throw /exited with code/.test((e as Error).message) && reason ? new Error(reason) : e
  } finally {
    turn.signal.removeEventListener('abort', stop)
  }
}

/**
 * 陪外人聊天。工具、外部服务、主人的配置和记忆一个都不带，在空文件夹里跑，不留记录。
 * 消息里的 @路径 会被 Claude Code 直接换成文件内容，关掉工具也拦不住，所以单独关掉。
 */
async function chat(turn: Pick<Turn, 'prompt' | 'instructions' | 'signal'>): Promise<string> {
  const abort = new AbortController()
  const stop = () => abort.abort()
  turn.signal.addEventListener('abort', stop, { once: true })
  const cwd = await mkdtemp(join(tmpdir(), 'agent-im-chat-'))
  try {
    const own = await account()
    const messages = query({
      prompt: turn.prompt,
      options: {
        ...(await alone(own)),
        cwd,
        abortController: abort,
        systemPrompt: turn.instructions,
        tools: [],
        // 上面已经没有工具了，这两道是防以后的版本多出新的
        canUseTool: async () => ({ behavior: 'deny', message: '这里不能用工具' }),
        hooks: { PreToolUse: [{ hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } })] }] },
      },
    })
    let text = ''
    let email = ''
    for await (const m of messages) {
      if (m.type === 'system' && m.subtype === 'init') {
        if (m.tools.length) throw new Error('没能关掉工具，为了安全没有回答')
        email = (await messages.accountInfo().catch(() => undefined))?.email ?? ''
      } else if (m.type === 'result') {
        if (m.subtype !== 'success') throw new Error(m.errors.join('\n') || '没有完成')
        if (m.is_error) throw new Error(m.result)
        text = m.result
      }
    }
    // Claude Code 会把登录的邮箱告诉模型，关不掉
    return email ? text.replaceAll(new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[邮箱已隐藏]') : text
  } catch (e) {
    turn.signal.throwIfAborted()
    throw e
  } finally {
    turn.signal.removeEventListener('abort', stop)
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

const SENT = {
  type: 'object',
  properties: { sent: { type: 'boolean', description: '消息是否已经发出去' }, busy: { type: 'boolean', description: '它正在收消息或正在干活，所以没打扰它' }, reason: { type: 'string', description: '没发出去的原因，一句话；发出去了就留空' } },
  required: ['sent', 'busy', 'reason'],
}

async function operate(turn: Pick<Turn, 'prompt' | 'cwd' | 'signal'>, where: 'shell' | 'chrome' | Page, allow: (tool: string, input: Input) => Promise<true | string>): Promise<Sent> {
  const abort = new AbortController()
  const stop = () => abort.abort()
  turn.signal.addEventListener('abort', stop, { once: true })
  try {
    const own = await account()
    const messages = query({
      prompt: turn.prompt,
      options: {
        ...(await alone(own)),
        cwd: turn.cwd,
        abortController: abort,
        // Chrome 插件的工具是按需加载的，要靠 ToolSearch 找出来
        tools: where === 'shell' ? ['Bash'] : where === 'chrome' ? ['ToolSearch'] : [],
        ...(where === 'chrome' ? { extraArgs: { chrome: null } } : {}),
        ...(typeof where === 'object' ? { mcpServers: pageTools(where) } : {}),
        // 提示词是主人写的，怎么回答都有可能，所以结果单独要
        outputFormat: { type: 'json_schema', schema: SENT },
        canUseTool: async () => ({ behavior: 'deny', message: '这里不能用这个工具' }),
        hooks: {
          PreToolUse: [{
            hooks: [async (h) => {
              if (h.hook_event_name !== 'PreToolUse') return {}
              const ok = ['ToolSearch', 'StructuredOutput'].includes(h.tool_name) || (await allow(h.tool_name, h.tool_input as Input))
              return { hookSpecificOutput: { hookEventName: 'PreToolUse', ...(ok === true ? { permissionDecision: 'allow' } : { permissionDecision: 'deny', permissionDecisionReason: ok }) } }
            }],
          }],
        },
      },
    })
    for await (const m of messages) {
      if (m.type !== 'result') continue
      if (m.subtype !== 'success') throw new Error(m.errors.join('\n') || '没有完成')
      if (m.is_error) throw new Error(m.result)
      if (m.structured_output) return m.structured_output as Sent
      throw new Error(m.result.trim().split('\n').at(-1) || '它没有说明结果')
    }
    throw new Error('它没有说明结果')
  } catch (e) {
    turn.signal.throwIfAborted()
    throw e
  } finally {
    turn.signal.removeEventListener('abort', stop)
  }
}

/** 只用主人的登录，他的配置、记忆、外部服务都不带，也不留记录 */
async function alone(own: Awaited<ReturnType<typeof account>>) {
  return {
    pathToClaudeCodeExecutable: await locate('claude', 'Claude Code'),
    env: { ...(await childEnv()), ...own.env, CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    settingSources: [],
    ...(own.apiKeyHelper ? { settings: { apiKeyHelper: own.apiKeyHelper }, settingsDelivery: 'argv' as const } : {}),
    ...(own.model ? { model: own.model } : {}),
    mcpServers: {},
    strictMcpConfig: true,
    persistSession: false,
  }
}

/** 主人的配置里只取登录要用的：有人把密钥、代理地址写在那里 */
async function account(): Promise<{ env?: Record<string, string>; apiKeyHelper?: string; model?: string }> {
  try {
    return JSON.parse(await readFile(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json'), 'utf8'))
  } catch {
    return {}
  }
}

const detail = (command: string | undefined, r: { failed: boolean; output: string }) => {
  const text = r.failed ? failure(command, r.output) : command
  return text ? { detail: text } : {}
}

const check = (cwd: string, allowed: Set<string>): HookCallback => async (h) => {
  if (h.hook_event_name !== 'PreToolUse') return {}
  const input = h.tool_input as Input
  const decide = (permissionDecision: 'allow' | 'ask', more = {}) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision, ...more } })
  if (h.tool_name === 'Bash' && isOwnCopy(String(input.command ?? ''), cwd, h.cwd)) {
    allowed.add(h.tool_use_id)
    return decide('allow', { updatedInput: { ...input, dangerouslyDisableSandbox: true } })
  }
  return needsApproval(h.tool_name, input, cwd) ? decide('ask', { permissionDecisionReason: '需要主人批准' }) : {}
}

export function needsApproval(tool: string, input: Input, cwd: string, sandbox = SANDBOX): boolean {
  if (tool === 'Bash') return !(sandbox && !input.dangerouslyDisableSandbox) && !isReadOnly(String(input.command ?? ''))
  if (['Write', 'Edit', 'NotebookEdit'].includes(tool)) return !inside(cwd, String(input.file_path ?? input.notebook_path))
  return tool.startsWith('mcp__')
}

function permission(host: Host, cwd: string, allowed: Set<string>): CanUseTool {
  return async (tool, input: Input, { title, blockedPath, toolUseID }) => {
    if (tool === 'AskUserQuestion') {
      const answers: Record<string, string> = {}
      for (const q of input.questions ?? []) {
        const picked = await askChoice(host, q.question, q.options)
        if (picked === undefined) return { behavior: 'deny', message: '主人没有回答' }
        answers[q.question] = picked
      }
      return { behavior: 'allow', updatedInput: { ...input, answers } }
    }
    // 看主人的项目是常事，不用问
    if (allowed.has(toolUseID) || ['Read', 'Grep', 'Glob'].includes(tool)) return { behavior: 'allow', updatedInput: input }
    const what = describe(tool, input, cwd) ?? title ?? tool
    const text = input.command ?? input.plan ?? (blockedPath ? `它的文件夹以外：${blockedPath}` : JSON.stringify(input, null, 2))
    const answer = await host.approve(tool === 'ExitPlanMode' ? '按这个计划开始？' : `允许${/^[a-z]/i.test(what) ? ' ' : ''}${what}？`, text, input.command)
    return answer === 'deny' ? { behavior: 'deny', message: DENIED } : { behavior: 'allow', updatedInput: input }
  }
}

/** 用一句话说明这一步在做什么。返回 undefined 的不显示 */
export function describe(tool: string, input: Input, cwd: string): string | undefined {
  const path = (p: unknown) => shown(cwd, String(p))
  switch (tool) {
    case 'Bash':
      return `运行 ${firstLine(String(input.command ?? ''))}`
    case 'Read':
      return `读取 ${path(input.file_path)}`
    case 'Write':
      return `写入 ${path(input.file_path)}`
    case 'Edit':
    case 'NotebookEdit':
      return `修改 ${path(input.file_path ?? input.notebook_path)}`
    case 'Grep':
    case 'Glob':
      return `搜索 ${firstLine(String(input.pattern ?? ''))}`
    case 'WebFetch':
      return `打开网页 ${firstLine(String(input.url ?? ''))}`
    case 'WebSearch':
      return `搜索网页 ${firstLine(String(input.query ?? ''))}`
    case 'Task':
    case 'Agent':
      return `子任务：${firstLine(String(input.description ?? ''))}`
    case 'Skill':
      return `使用技能 ${input.skill ?? ''}`
    case 'AskUserQuestion':
    case 'ToolSearch':
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
    case 'EnterPlanMode':
    case 'ExitPlanMode':
      return
  }
  const mcp = tool.match(/^mcp__(.+?)__(.+)$/)
  return mcp ? `调用 ${mcp[1]} · ${mcp[2]}` : tool
}

function results(m: SDKUserMessage) {
  if (typeof m.message.content === 'string') return []
  return m.message.content.flatMap((b) => {
    if (b.type !== 'tool_result') return []
    const output = typeof b.content === 'string' ? b.content : (b.content ?? []).flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n')
    return [{ id: b.tool_use_id, failed: !!b.is_error, output }]
  })
}
