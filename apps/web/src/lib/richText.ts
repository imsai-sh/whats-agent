export type Token =
  | { t: 'text' | 'code' | 'mention'; v: string }
  | { t: 'pre'; v: string; lang: string }
  | { t: 'link'; v: string; href: string }
  | { t: 'bold'; children: Token[] }

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Agent 常用 Markdown 回复。只识别聊天里最常见的几种：代码块、行内代码、加粗、标题、链接和 @ 点名，
 * 其余原样显示。输出结构化片段，由 React 渲染，不拼 HTML。
 */
export function tokenize(text: string, names: string[] = []): Token[] {
  const out: Token[] = []
  // split 带两个捕获组：每三段依次是普通文字、语言、代码
  const parts = text.split(/```([\w+#.-]*)[ \t]*\n([\s\S]*?)\n?```[ \t]*\n?/)
  for (let i = 0; i < parts.length; i += 3) {
    // 去掉紧贴代码块的一个换行，代码块自己会换行
    const plain = i + 1 < parts.length ? parts[i]!.replace(/\n{1,2}$/, '') : parts[i]!
    out.push(...inline(i ? plain.replace(/^\n/, '') : plain, names))
    if (i + 1 < parts.length) out.push({ t: 'pre', lang: parts[i + 1]!, v: parts[i + 2]! })
  }
  return out
}

function inline(text: string, names: string[]): Token[] {
  // 名字长的优先，避免 @小明明 只匹配到 @小明
  const mention = [...names].sort((a, b) => b.length - a.length).map(escape).join('|')
  const re = new RegExp([
    '`([^`\\n]+)`',
    '\\*\\*(\\S(?:[^\\n]*?\\S)?)\\*\\*',
    '^#{1,6} +([^\\n]+)',
    '\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)',
    '(https?:\\/\\/[^\\s<>"\'`，。；：！？、）】」》]+)',
    ...(mention ? [`(@(?:${mention}))`] : []),
  ].join('|'), 'gim')
  const out: Token[] = []
  let at = 0
  for (const m of text.matchAll(re)) {
    if (m.index > at) out.push({ t: 'text', v: text.slice(at, m.index) })
    at = m.index + m[0].length
    if (m[1]) out.push({ t: 'code', v: m[1] })
    else if (m[2] || m[3]) out.push({ t: 'bold', children: inline((m[2] || m[3])!, names) })
    else if (m[4]) out.push({ t: 'link', v: m[4], href: m[5]! })
    else if (m[6]) {
      // 句末的英文标点不算链接的一部分
      const href = m[6].replace(/[.,;:!?)\]*]+$/, '')
      at -= m[6].length - href.length
      out.push({ t: 'link', v: href, href })
    } else out.push({ t: 'mention', v: m[7]! })
  }
  if (at < text.length) out.push({ t: 'text', v: text.slice(at) })
  return out
}
