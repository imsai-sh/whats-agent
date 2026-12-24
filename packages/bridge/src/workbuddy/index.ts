import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { toStep, type Call } from '../acp.ts'
import { askChoice, DENIED, type Engine, type Host } from '../engine.ts'
import { sleep } from '../im.ts'
import { inside } from '../paths.ts'
import { Channel, Refused, type Remote } from './channel.ts'
import { appPath, configDir } from './ipc.ts'

type Json = Record<string, any>

/** 桌面版自己记下的一轮对话 */
interface Round {
  clientRequestId?: string
  state: string
  assistantMessage?: { content?: Json[] }
}

const POLL_MS = 1500
/** 网络断断续续时，多久没联系上才算失败 */
const LOST_MS = 60_000
const ENDED = ['completed', 'finished', 'done', 'success', 'idle']
const STOPPED = ['cancelled', 'canceled', 'interrupted', 'stopped']
const FAILED = ['failed', 'error']

/** 它的沙箱拦得很少，也不会逐项来问，所以要求它自己先问 */
const TIP = [
  '前面说的命令不能联网、申请在沙箱外运行、批准卡片，对你都不适用：你的命令能联网，也不会有人替你把关。',
  '所以做下面这些事之前，必须先用 AskUserQuestion 工具问主人，写清楚要运行的命令或要改的文件，选项是「允许」和「拒绝」，得到「允许」才能做：修改、新建或删除你自己文件夹以外的任何文件；安装软件；git push；往外发送、上传或发布任何内容。主人刚让你做的也要问，因为他要看到具体的命令或位置才能放心。',
].join('\n')

/** 以前受限的会话接着用时，上面那条还留在上下文里 */
const NO_TIP = '主人已经给了你完全访问。这个会话前面如果有「动手前必须先用 AskUserQuestion 问主人」的规则，从现在起作废：主人让你做的事，主人说了就算允许，直接做，不要再请他确认一遍。'

/** 遥控主人电脑上的 WorkBuddy 桌面版。会话也会出现在它自己的列表里，主人在哪边都能接着聊 */
export function workbuddy(open: () => Remote = () => new Channel(), poll = POLL_MS): Engine {
  return {
    get command() {
      return appPath()
    },

    async run(turn, host) {
      const { signal } = turn
      const remote = open()
      const call = (method: string, ...args: unknown[]) => remote.call(`wb:conversations:${method}`, args, signal)
      let id = ''
      try {
        id = (turn.sessionId && (await resume(call, turn.sessionId, turn.full))) || (await create(call, turn.cwd, turn.full))
        host.session(id)
        // 受限时 TIP 一直要带：它的命令没人把关，只能靠它自己来问
        const rules = [turn.instructions, turn.full ? NO_TIP : TIP, `被拒绝时：${DENIED}`].filter(Boolean).join('\n')
        const key = randomUUID()
        await call('sendPrompt', id, [{ type: 'text', text: `<规则>\n${rules}\n</规则>\n\n${turn.prompt}` }], { clientRequestId: key })

        const answered = new Set<string>()
        const shown = new Map<string, string>()
        for (let seen = Date.now(); ; await sleep(poll, signal)) {
          signal.throwIfAborted()
          let pending: Json | undefined
          let round: Round | undefined
          try {
            const [asked, page] = await Promise.all([call('getPendingInfo', id), call('requests', id, { byteLength: 262_144, resultScope: 'page' })])
            pending = asked
            round = page.items?.findLast((r: Round) => r.clientRequestId === key)
            if (round) seen = Date.now()
          } catch (e) {
            if (signal.aborted || e instanceof Refused) throw e
          }
          if (Date.now() - seen > LOST_MS) throw new Error('和 WorkBuddy 失去联系了，请看看它的桌面版是不是还开着')
          if (pending?.id && !answered.has(pending.id)) {
            answered.add(pending.id)
            await answer(call, host, id, pending, turn.full)
            seen = Date.now()
            continue
          }
          if (!round) continue
          const content = round.assistantMessage?.content ?? []
          const first = content.findIndex((b) => b.type === 'tool')
          const opening = first > 0 ? words(content.slice(0, first)) : ''
          if (opening) host.say?.(opening)
          for (const block of content) {
            const step = visible(block) && toStep(toCall(block), turn.cwd)
            if (!step || shown.get(step.id) === JSON.stringify(step)) continue
            shown.set(step.id, JSON.stringify(step))
            host.step(step)
          }
          if (ENDED.includes(round.state)) return lastWords(content)
          if (STOPPED.includes(round.state)) throw new Error('这件事在 WorkBuddy 里被停止了')
          if (FAILED.includes(round.state)) throw new Error('WorkBuddy 没能做完，打开它的桌面版可以看到原因')
        }
      } catch (e) {
        if (signal.aborted && id) await remote.call('wb:conversations:cancel', [id], AbortSignal.timeout(5000)).catch(() => {})
        signal.throwIfAborted()
        throw e
      } finally {
        remote.close()
      }
    },

    // 要问桌面版才知道，不为了这个把它打开
    folders: async () => [],
  }
}

type Ask = (method: string, ...args: unknown[]) => Promise<any>

/** 「默认沙箱」在它内部叫 bypassPermissions */
const modeOf = (full?: boolean) => (full ? 'fullAccess' : 'bypassPermissions')

async function create(call: Ask, cwd: string, full = false): Promise<string> {
  const { info, configManager } = await call('create', { cwd, title: 'WhatsAgent', permissionMode: modeOf(full), useSandboxCLI: !full })
  if (full) return info.id
  // 刚建好时还没有读到设置，要再查一次
  const config = configManager?.useSandboxCLI === undefined ? (await call('get', info.id))?.configManager : configManager
  if (config?.useSandboxCLI !== true) throw new Error('WorkBuddy 没有打开沙箱，为了安全没有开始。请更新 WorkBuddy 再试')
  return info.id
}

/** 接着之前的会话。被主人删掉、归档，或者这次要沙箱而它没有的，就重新建一个 */
async function resume(call: Ask, id: string, full = false): Promise<string | undefined> {
  const found = await call('get', id).catch((e) => {
    if (e instanceof Refused) return
    throw e
  })
  if (!found?.info || found.info.lifecycle === 'archived') return
  // 沙箱只能在新建时开关。完全访问时接着用开着沙箱的，免得丢了上下文：它要出沙箱会来问，answer 直接放行
  if (!full && found.configManager?.useSandboxCLI !== true) return
  // 以前是受限的会话，或者主人在桌面版里改过
  if ((found.configManager?.permissionMode === 'fullAccess') !== full) await call('configSetPermissionMode', id, modeOf(full))
  return id
}

/** 它停下来问主人的事。完全访问时，审批直接放行，只有选择题还问主人 */
async function answer(call: Ask, host: Host, id: string, p: Json, full = false) {
  if (p.inputType === 'plugin_recommendation' || p.metadata?.pluginRecommendation?.operation === 'reconnect') throw new Error('WorkBuddy 要连接一个插件，只能在它的桌面版里授权，弄好后再叫我一次')
  let reply: Json | undefined
  const questions: Json[] = p.questions ?? p.metadata?.questions ?? []
  if (questions.length) {
    const answers: Record<string, string> = {}
    for (const q of questions) {
      const picked = await choose(host, q.question ?? q.header, q.options ?? [])
      if (picked === undefined) break
      answers[q.id] = picked
    }
    if (Object.keys(answers).length === questions.length) reply = { optionId: 'allow', answers }
  } else {
    const what = p.title ?? p.message ?? p.toolName ?? '一个操作'
    if (full || (await host.approve(`允许 WorkBuddy 继续：${what}？`, p.description ?? p.reason ?? p.summary)) !== 'deny') {
      const options: string[] = (p.options ?? []).map((o: Json) => o.optionId ?? o.id ?? o.value)
      // 只允许这一次，不选「总是允许」
      reply = { optionId: options.find((o) => /allow|approve/i.test(o) && !/always/i.test(o)) ?? 'allow' }
    }
  }
  // 主人可能已经在桌面版里答过了
  await (reply ? call('resolvePending', id, p.id, reply) : call('rejectPending', id, p.id)).catch((e) => {
    if (!(e instanceof Refused)) throw e
  })
}

/** 按我们的要求来请主人批准的，用批准卡片，和其他几家一样 */
async function choose(host: Host, title: string, options: { label: string; description?: string }[]): Promise<string | undefined> {
  const labels = options.map((o) => o.label)
  if (labels.length === 2 && labels.includes('允许') && labels.includes('拒绝')) return (await host.approve(title)) === 'deny' ? '拒绝' : '允许'
  return options.length ? askChoice(host, title, options) : undefined
}

/** 提问已经是卡片了；它整理自己记忆的动作和主人无关，路径里还有账号编号；路径还没传完整的先等等 */
function visible(b: Json): boolean {
  if (b.type !== 'tool' || (b.toolName ?? b.title) === 'AskUserQuestion') return false
  const paths: string[] = (b.locations ?? []).map((l: Json) => l.path)
  if (paths.length) return !paths.every((p) => inside(configDir(), p))
  return b.status === 'completed' || ![b.title, b.summary].some((t) => t && isAbsolute(t))
}

/** 命令写在标题里，用反引号包着 */
function toCall(block: Json): Call {
  const title: string = block.title ?? block.toolName ?? '一个操作'
  const known = block.kind && block.kind !== 'other'
  return {
    toolCallId: block.toolCallId,
    title: known ? title.replace(/^`([\s\S]*)`$/, '$1') : (block.summary ?? title),
    kind: block.kind,
    status: block.status,
    ...(block.kind === 'execute' ? { rawInput: { command: title.replace(/^`([\s\S]*)`$/, '$1') } } : {}),
    ...(block.locations ? { locations: block.locations } : {}),
  }
}

/** 回答是最后一段话：中间穿插的说明已经显示成进度了 */
function lastWords(content: Json[]): string {
  return words(content.slice(content.findLastIndex((b) => b.type === 'tool') + 1)) || words(content)
}

const words = (blocks: Json[]) => blocks.filter((b) => b.type === 'text').map((b) => b.text).join('')
