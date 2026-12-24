import { homedir } from 'node:os'
import { askChoice, failure, firstLine, type Engine, type Host } from './engine.ts'
import { shown } from './paths.ts'
import { CLIENT, Rpc, type Program } from './rpc.ts'

/**
 * 用本机安装的 Codex 干活。和官方 IDE 插件一样，通过 `codex app-server` 的 JSON-RPC 驱动它。
 * 类型可以用 `codex app-server generate-ts` 生成，这里只写用到的部分。
 */
type Item = { id: string } & (
  | { type: 'agentMessage'; text: string; phase: string | null }
  | { type: 'commandExecution'; command: string; status: string; aggregatedOutput: string | null }
  | { type: 'fileChange'; status: string; changes: { path: string; kind: { type: 'add' | 'delete' | 'update' } }[] }
  | { type: 'mcpToolCall'; server: string; tool: string; status: string }
  | { type: 'webSearch'; query?: string }
  | { type: 'other' }
)

const CODEX: Program = { command: 'codex', product: 'Codex', args: ['app-server'] }

const initialize = async (rpc: Rpc) => {
  await rpc.request('initialize', { clientInfo: CLIENT, capabilities: null })
  rpc.notify('initialized')
}

export const codex: Engine = {
  command: CODEX.command,

  async run(turn, host) {
    const files = new Map<string, string>()
    let answer = ''
    let interrupt: (() => void) | undefined
    let finish!: (error?: Error) => void
    const finished = new Promise<void>((resolve, reject) => (finish = (e) => (e ? reject(e) : resolve())))
    finished.catch(() => {})

    const rpc = await Rpc.open(CODEX, turn.cwd, {
      request: (method, params) => respond(method, params, host, files),
      notify(method, params) {
        if (method === 'item/started' || method === 'item/completed') {
          const item = params.item as Item
          if (item.type === 'agentMessage') {
            if (method !== 'item/completed') return
            if (item.phase === 'commentary') host.say?.(item.text)
            else answer = item.text
            return
          }
          const label = describe(item, turn.cwd)
          if (!label) return
          // 有的模型不标 commentary：后面还有动作，就不是最后的回答
          if (answer) host.say?.(answer)
          if (item.type === 'fileChange') files.set(item.id, label)
          const status = method === 'item/started' ? 'running' : 'status' in item && ['failed', 'declined'].includes(item.status) ? 'failed' : 'done'
          const text = item.type !== 'commandExecution' ? '' : status === 'failed' ? failure(unwrap(item.command), item.aggregatedOutput ?? '') : unwrap(item.command)
          host.step({ id: item.id, label, status, ...(text ? { detail: text } : {}) })
        } else if (method === 'turn/completed') {
          const { status, error } = params.turn
          finish(status === 'completed' ? undefined : new Error(error?.message ?? '已中断'))
        }
      },
    })
    return rpc.run(
      turn.signal,
      async () => {
        await initialize(rpc)
        const options = {
          cwd: turn.cwd,
          ...(turn.instructions ? { developerInstructions: turn.instructions } : {}),
          // 受限时，自己的文件夹里随便改，出了文件夹或要联网就来问主人。两种都写死，不受主人平时的设置影响，
          // 只有他在 ~/.codex/rules 里设过总是允许的命令仍然不问
          ...(turn.full ? { sandbox: 'danger-full-access', approvalPolicy: 'never' } : { sandbox: 'workspace-write', approvalPolicy: 'on-request' }),
          approvalsReviewer: 'user',
        }
        const start = () => rpc.request('thread/start', options)
        // 之前的上下文被清理了就从头开始，聊天记录里有背景
        const { thread } = turn.sessionId ? await rpc.request('thread/resume', { threadId: turn.sessionId, excludeTurns: true, ...options }).catch(start) : await start()
        host.session(thread.id)
        const started = await rpc.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: turn.prompt, text_elements: [] }] })
        interrupt = () => void rpc.request('turn/interrupt', { threadId: thread.id, turnId: started.turn.id }).catch(() => {})
        if (turn.signal.aborted) interrupt()
        await finished
        return answer
      },
      () => (interrupt ? interrupt() : rpc.kill()),
    )
  },

  async folders() {
    const rpc = await Rpc.open(CODEX, homedir())
    return rpc.run(AbortSignal.timeout(15_000), async () => {
      await initialize(rpc)
      const { data } = await rpc.request('thread/list', { limit: 100 })
      return data.map((t: { cwd: string; updatedAt: number }) => ({ dir: t.cwd, at: t.updatedAt * 1000 }))
    })
  },
}

/** Codex 反过来问我们的事 */
async function respond(method: string, params: any, host: Host, files: Map<string, string>): Promise<object> {
  const decision = async (title: string, detail?: string) => ({ once: 'accept', task: 'acceptForSession', deny: 'decline' })[await host.approve(title, detail)]
  const why = params.reason ? `${params.reason}\n\n` : ''
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const command = unwrap(params.command ?? '')
      return { decision: await decision(`允许运行 ${firstLine(command) || '命令'}？`, why + command) }
    }
    case 'item/fileChange/requestApproval':
      return { decision: await decision(`允许${files.get(params.itemId) ?? '修改文件'}？`, why.trim() || undefined) }
    case 'item/permissions/requestApproval': {
      const answer = await host.approve('允许更多权限？', why + JSON.stringify(params.permissions, null, 2))
      return { permissions: answer === 'deny' ? {} : params.permissions, scope: answer === 'task' ? 'session' : 'turn' }
    }
    case 'item/tool/requestUserInput': {
      const answers: Record<string, { answers: string[] }> = {}
      for (const q of params.questions) {
        const picked = q.options?.length ? await askChoice(host, q.question, q.options) : undefined
        answers[q.id] = { answers: picked ? [picked] : [] }
      }
      return { answers }
    }
    case 'mcpServer/elicitation/request': {
      // 自带的 Computer Use 每碰一个新 App 都会来问
      const { connector_id, tool_params } = params._meta ?? {}
      const ok = connector_id === 'computer-use' && typeof tool_params?.app === 'string' && (await host.useApp?.(tool_params.app))
      return ok ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null }
    }
  }
  throw new Error(`WhatsAgent 不支持 ${method}`)
}

function describe(item: Item, cwd: string): string | undefined {
  switch (item.type) {
    case 'commandExecution':
      return `运行 ${firstLine(unwrap(item.command))}`
    case 'fileChange': {
      const verb = { add: '写入', delete: '删除', update: '修改' }
      return item.changes.map((c) => `${verb[c.kind.type]} ${shown(cwd, c.path)}`).join('，') || '修改文件'
    }
    case 'mcpToolCall':
      return `调用 ${item.server} · ${item.tool}`
    case 'webSearch':
      return `搜索网页 ${firstLine(item.query ?? '')}`
  }
}

/** Codex 把命令包成 /bin/zsh -lc '…'，显示时只留里面的 */
export const unwrap = (command: string) => {
  const m = command.match(/^\S*\/(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/)
  return m ? m[2]!.replaceAll(`'\\''`, "'") : command.replace(/^\S*\/(?:ba|z)?sh -l?c /, '')
}
