import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { LocalAgent } from '@agent-im/protocol'
import { childEnv, find } from './exec.ts'

/** 自己不带 Computer Use 的 Agent，借 Orca 的命令行操作电脑。Orca 桌面版要开着 */

const IN_APP = '/Applications/Orca.app/Contents/Resources/bin/orca'

/** 优先用 App 里的：装在系统路径上的那个链接可能是坏的 */
export const findOrca = async () => (process.env.AGENT_IM_ORCA ? find(process.env.AGENT_IM_ORCA) : ((await find(IN_APP)) ?? (await find('orca'))))

/** 这台机器上的 Orca Bot。用它自己的命令查，Orca 没在运行时查不到 */
export async function scanOrca(): Promise<LocalAgent[]> {
  // Linux 的读屏软件也叫 orca，没用过 Orca 的机器上不去碰它
  if (!process.env.AGENT_IM_ORCA && !(await access(join(homedir(), '.orca/bots')).then(() => true, () => false))) return []
  const path = await findOrca()
  if (!path) return []
  const env = await childEnv()
  const out = await new Promise<string>((resolve) => execFile(path, ['bot', 'list', '--environment', 'local', '--json'], { env, timeout: 10_000 }, (e, stdout) => resolve(e ? '' : stdout)))
  try {
    const bots: { id?: unknown; name?: unknown }[] = JSON.parse(out).result.bots
    return bots.flatMap(({ id, name }) => (typeof id === 'string' && /^[\w-]{1,64}$/.test(id) && typeof name === 'string' ? [{ vendor: 'orca' as const, id, name }] : []))
  } catch {
    return []
  }
}

const COMMON = ['--app', '--json', '--no-screenshot', '--full-tree', '--window-id', '--window-index', '--screenshot-max-edge', '--screenshot-format', '--screenshot-scale']
const ALONE = ['--json', '--no-screenshot', '--full-tree']
const POINT = ['--element-index', '--x', '--y']
/** 能用的命令和参数。菜单、拖动、辅助功能的附加操作（归档、删除对话都在里面）不给用 */
const VERBS: Record<string, string[]> = {
  'get-app-state': [...COMMON, '--query', '--max-elements', '--element-index'],
  'list-windows': COMMON,
  wait: [...COMMON, '--text', '--enabled', '--window-title', '--timeout'],
  scroll: [...COMMON, ...POINT, '--direction', '--pages'],
  click: [...COMMON, ...POINT, '--click-count'],
  'set-value': [...COMMON, '--element-index', '--value'],
  'type-text': [...COMMON, '--element-index', '--text'],
  'paste-text': [...COMMON, '--text'],
  'press-key': [...COMMON, '--key'],
  hotkey: [...COMMON, '--key'],
}

export const SEND = /^(?:(?:cmdorctrl|cmd|command|meta|ctrl|control)\+)?(?:return|enter)$/i
/** 新建、搜索、切换对话要用的。退出、关窗口、删除不行 */
export const KEYS = /^(?:tab|escape|esc|(?:arrow)?(?:up|down|left|right)|page_?(?:up|down)|home|end|(?:cmdorctrl|cmd|command|meta)\+[nkfl])$/i

/** look：看或点；type：写入的文字；send：按回车 */
export type Action = 'look' | 'send' | { type: string }

/**
 * 这条命令在做什么，不允许的返回 undefined：只能对指定的 App，不能删东西、退出。
 * apps：那个 App 的 bundle id 和名字
 * 窗口里的文字可能是别人写的，不能让 Agent 被它带着去做别的
 */
export function orcaAction(command: string, orcaPath: string, apps: string[]): Action | undefined {
  let rest = command.trim()
  if (rest.startsWith(`"${orcaPath}"`)) rest = rest.slice(orcaPath.length + 2)
  else if (rest.startsWith(orcaPath)) rest = rest.slice(orcaPath.length)
  else if (/^orca\s/.test(rest)) rest = rest.slice(4)
  else return
  if (rest.includes('\n') || /[\\$`;&|<>(){}*?!#~]/.test(rest.replace(/'[^']*'|"[^"\\$`]*"/g, ''))) return
  const args = rest.match(/'[^']*'|"[^"\\$`]*"|[^\s'"]+|\S/g)?.map((a) => (/^(['"]).*\1$/s.test(a) ? a.slice(1, -1) : a)) ?? []
  const [computer, verb = '', ...flags] = args
  if (computer !== 'computer') return
  if (verb === '--help' || verb === 'list-apps') return flags.every((f) => f === '--json') ? 'look' : undefined
  if (flags.length === 1 && flags[0] === '--help') return Object.hasOwn(VERBS, verb) ? 'look' : undefined
  const allowed = Object.hasOwn(VERBS, verb) ? VERBS[verb]! : []
  const given = new Map<string, string>()
  for (let i = 0; i < flags.length; i++) {
    const name = flags[i]!
    if (!allowed.includes(name) || given.has(name)) return
    given.set(name, ALONE.includes(name) ? '' : (flags[++i] ?? ''))
  }
  if (!apps.includes(given.get('--app') ?? '')) return
  const type = (text = '') => (text.trim() ? { type: text } : undefined)
  switch (verb) {
    case 'set-value':
      return type(given.get('--value'))
    case 'type-text':
    case 'paste-text':
      return type(given.get('--text'))
    case 'press-key':
    case 'hotkey': {
      const key = given.get('--key') ?? ''
      return SEND.test(key) ? 'send' : KEYS.test(key) ? 'look' : undefined
    }
  }
  return 'look'
}
