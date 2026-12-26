import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { KEYS, SEND, type Action } from './orca.ts'

/** 桌面版自带的浏览器里，已经打开的一个网站。主人在里面登录过，Agent 只能看到这一个页面 */
export interface Page {
  /** 停在哪个网站，如 muse.ai */
  site: string
  /** 网址是不是还在这个网站里 */
  allows(url: string): boolean
  open(url: string): Promise<void>
  look(): Promise<string>
  screenshot(): Promise<Buffer>
  click(ref: string): Promise<void>
  type(ref: string, text: string): Promise<void>
  press(key: string): Promise<void>
  scroll(direction: 'up' | 'down'): Promise<void>
  /** 页面上这个编号写着什么字 */
  label(ref: string): string
  /** 告诉正看着窗口的主人，现在在做哪一步 */
  progress(step: string): void
}

const NAME = 'page'
const REF = /^e\d+$/

/** 这一步在做什么，不允许的返回 undefined */
export function pageActions(name: string, input: Record<string, any>, page: Page): Action[] | undefined {
  switch (name.replace(`mcp__${NAME}__`, '')) {
    case 'look':
    case 'screenshot':
    case 'scroll':
      return ['look']
    case 'open':
      return page.allows(String(input.url)) ? ['look'] : undefined
    case 'click':
      return REF.test(input.ref) ? ['look'] : undefined
    case 'type':
      return REF.test(input.ref) && typeof input.text === 'string' && input.text ? [{ type: input.text }] : undefined
    case 'press':
      return SEND.test(input.key) ? ['send'] : KEYS.test(input.key) ? ['look'] : undefined
  }
}

/** 给主人看的一句话 */
export function pageStep(name: string, input: Record<string, any>, page: Page): string {
  switch (name.replace(`mcp__${NAME}__`, '')) {
    case 'open':
      return '打开对话'
    case 'click': {
      const label = page.label(input.ref)
      return label ? `点「${label}」` : '点一下'
    }
    case 'type':
      return '写提醒'
    case 'press':
      return SEND.test(input.key) ? '发送' : '找对话'
    case 'scroll':
      return '翻看消息'
    default:
      return '看它在做什么'
  }
}

/** 页面太长时留开头和结尾：开头是菜单和对话列表，结尾是最新的消息和输入框 */
const HEAD = 8_000
const TAIL = 24_000
export const shorten = (s: string) => (s.length > HEAD + TAIL ? `${s.slice(0, HEAD)}\n…（中间省略）…\n${s.slice(-TAIL)}` : s)

/** 给 Claude Code 的工具。没有跑脚本、上传文件、看网络请求这些 */
export function pageTools(page: Page) {
  const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] })
  const seen = async () => text(shorten(await page.look()))
  const after = async (step: Promise<void>) => {
    await step
    // 等页面反应过来再看
    await new Promise((r) => setTimeout(r, 1000))
    return seen()
  }
  const ref = z.string().describe('页面内容里的编号，如 e12')
  return {
    [NAME]: createSdkMcpServer({
      name: NAME,
      // 一共就这几个，直接给它，不用先搜
      alwaysLoad: true,
      tools: [
        tool('look', `看浏览器里现在的页面。已经打开了 ${page.site}，只能在这个网站里操作`, {}, seen),
        tool('screenshot', '截图。文字内容看不明白时再用', {}, async () => ({ content: [{ type: 'image' as const, data: (await page.screenshot()).toString('base64'), mimeType: 'image/png' }] })),
        tool('open', `打开 ${page.site} 里的另一个网址，返回打开后的页面`, { url: z.string() }, ({ url }) => after(page.open(url))),
        tool('click', '点一下，返回点完后的页面', { ref }, (a) => after(page.click(a.ref))),
        tool('type', '在输入框里接着写，不会清空原来的，也不会发送', { ref, text: z.string() }, async (a) => {
          await page.type(a.ref, a.text)
          return text('写好了')
        }),
        tool('press', '按一个键，返回按完后的页面。发送用 Enter', { key: z.string() }, (a) => after(page.press(a.key))),
        tool('scroll', '滚动页面，返回滚动后的页面', { direction: z.enum(['up', 'down']) }, (a) => after(page.scroll(a.direction))),
      ],
    }),
  }
}
