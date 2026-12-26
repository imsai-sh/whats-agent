import type { DecisionOption, TaskStep } from '@agent-im/protocol'
import type { Page } from './page.ts'

/** 真正干活的本机命令行 Agent：Claude Code 和 Codex 各有一个实现，其他的走通用的 ACP */
export interface Engine {
  /** 命令名，或桌面 App 的位置，用来判断这台电脑上装没装 */
  command: string
  run(turn: Turn, host: Host): Promise<string>
  /** 陪外人聊天：不给任何工具，碰不到主人的文件、命令和账号。没有实现的用 run 陪聊，要批准的一律拒绝 */
  chat?(turn: Pick<Turn, 'prompt' | 'instructions' | 'signal'>): Promise<string>
  /**
   * 只替主人操作一下界面：主人的配置、记忆、文件一概不带，每一步都先问 allow，返回字符串就是不允许的原因。
   * where：shell 只给命令行；chrome 用 Chrome 插件操作网页；给了页面就只能操作那个页面
   */
  operate?(turn: Pick<Turn, 'prompt' | 'cwd' | 'signal'>, where: 'shell' | 'chrome' | Page, allow: (tool: string, input: Record<string, any>) => Promise<true | string>): Promise<Sent>
  /** 主人用它干过活的文件夹。只取路径，不读对话内容 */
  folders(): Promise<Folder[]>
}

/** 提醒发出去了没有，没有的话是为什么 */
export interface Sent {
  sent: boolean
  /** 它在收消息或正在干活，用不着提醒 */
  busy?: boolean
  reason: string
}

export interface Folder {
  dir: string
  /** 最近一次使用的时间，毫秒 */
  at: number
}

export interface Turn {
  /** 这次要它做的事 */
  prompt: string
  /** 一直有效的规则：它是谁、在哪个会话里、谁能指挥它 */
  instructions: string
  /** Bot 自己的文件夹 */
  cwd: string
  /** 完全访问：不进沙箱，也不逐项请主人批准。没写就是受限的，新的调用方忘了写也不会放开 */
  full?: boolean
  /** 接着这个会话之前的上下文继续 */
  sessionId?: string
  /** 主人点了停止，或 Bridge 要退出 */
  signal: AbortSignal
}

/** 干活过程中能做的事 */
export interface Host {
  /** 记下上下文的 ID，下次接着用 */
  session(id: string): void
  /** 动手前或中途说的话。最后的回答不走这里，由 run 返回 */
  say?(text: string): void
  /** 新增或更新一步。同一个 id 是同一步 */
  step(step: TaskStep): void
  /** 请主人批准一个敏感操作。要运行命令时，command 是原样的命令。task：这次任务里的后续操作也都允许 */
  approve(title: string, detail?: string, command?: string): Promise<'once' | 'task' | 'deny'>
  /** 请主人选一个。返回选项 id，没有得到答复时返回 undefined */
  ask(question: { title: string; detail?: string; options: DecisionOption[] }): Promise<string | undefined>
  /** 能不能操作这个桌面 App。没有就是一律不行 */
  useApp?(bundleId: string): Promise<boolean>
}

/** 回答 Agent 提出的选择题，返回选中的文字 */
export async function askChoice(host: Host, title: string, choices: { label: string; description?: string }[]): Promise<string | undefined> {
  const picked = await host.ask({
    title,
    ...(choices.some((c) => c.description) ? { detail: choices.map((c) => `${c.label}：${c.description ?? ''}`).join('\n') } : {}),
    options: choices.map((c, i) => ({ id: String(i), label: c.label })),
  })
  return picked === undefined ? undefined : choices[Number(picked)]?.label
}

export const firstLine = (s: string, max = 100) => {
  const line = s.trim().split('\n', 1)[0]!
  return line.length > max || line.length < s.trim().length ? `${line.slice(0, max)}…` : line
}

/** 失败时附上输出的末尾，成功的不带：输出里可能有不该让群里其他人看到的内容 */
export const failure = (command: string | undefined, output: string) => [command, output.trim().slice(-800)].filter(Boolean).join('\n\n')

/** 主人拒绝之后告诉 Agent 的话 */
export const DENIED = '主人拒绝了这个操作。不要换个方式绕过，告诉主人你原本想做什么。'
