import { KEYS, SEND, type Action } from './orca.ts'

/** Claude Code 用主人 Chrome 里的 Claude 插件操作网页。它只在自己新开的一组标签页里动，看不到主人别的标签页 */

const LOOK = ['tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'list_connected_browsers', 'select_browser', 'find', 'read_page', 'get_page_text']
const MOUSE = ['left_click', 'double_click', 'triple_click', 'hover', 'scroll', 'scroll_to', 'screenshot', 'zoom', 'wait']

/** 这一步在做什么，不允许的返回 undefined。只能打开那一个网站；跑脚本、上传文件、看网络请求都不给用 */
export function chromeActions(tool: string, input: Record<string, any>, site: URL): Action[] | undefined {
  const name = tool.replace(/^mcp__claude-in-chrome__/, '')
  if (name === 'browser_batch') {
    const all = (Array.isArray(input.actions) ? input.actions : []).map((a) => (a?.name === 'browser_batch' ? undefined : chromeActions(String(a?.name), a?.input ?? {}, site)))
    return all.length && all.every((a) => !!a) ? all.flat() : undefined
  }
  if (LOOK.includes(name)) return ['look']
  if (name === 'navigate') {
    const url = String(input.url).replace(/^(?!https?:\/\/)/i, 'https://')
    return URL.canParse(url) && new URL(url).origin === site.origin ? ['look'] : undefined
  }
  if (name === 'form_input') return typeof input.value === 'string' ? [{ type: input.value }] : undefined
  if (name !== 'computer' || input.save_to_disk) return
  const text = String(input.text ?? '')
  if (input.action === 'type') return [{ type: text }]
  if (input.action === 'key') return (input.repeat ?? 1) === 1 && SEND.test(text) ? ['send'] : KEYS.test(text) ? ['look'] : undefined
  return MOUSE.includes(input.action) ? ['look'] : undefined
}
