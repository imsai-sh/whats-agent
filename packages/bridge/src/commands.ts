import { basename, resolve } from 'node:path'
import { inside } from './paths.ts'

/** 哪些 shell 命令不用问主人。拿不准的都要问 */

const SAFE = new Set([
  'ls', 'cat', 'head', 'tail', 'pwd', 'cd', 'wc', 'grep', 'rg', 'tree', 'stat', 'file', 'du', 'df', 'which', 'echo', 'printf',
  'uniq', 'cut', 'tr', 'jq', 'diff', 'basename', 'dirname', 'realpath', 'date', 'uname', 'whoami', 'true', 'test', '[',
])
const GIT = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'blame', 'ls-files', 'shortlog', 'describe'])

/** 只看不改 */
export function isReadOnly(command: string): boolean {
  // 引号里的内容不影响结构，但双引号里的 $() 和反引号仍会执行
  if (/`|\$\(|<\(|>\(/.test(command.replace(/'[^']*'/g, ''))) return false
  const bare = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'Q').replace(/\s*(?:[12&]?>\s*\/dev\/null|2>&1)(?=\s|[;|&]|$)/g, '')
  if (/[<>\\]/.test(bare)) return false
  const parts = bare.split(/&&|\|\||[;|\n]/).map((p) => p.trim()).filter(Boolean)
  return parts.length > 0 && parts.every(safe)
}

function safe(part: string): boolean {
  if (part.includes('&')) return false
  const [name, ...args] = part.split(/\s+/)
  // --output=文件、--ext-diff、--pre 这类参数会写文件或执行别的程序
  if (args.some((a) => /^--(?:output|ext-diff|textconv|pre|open-files-in-pager|compile|files0-from)\b/.test(a))) return false
  if (name === 'find') return !args.some((a) => /^-(?:exec|ok|delete|fprint|fls)/.test(a))
  if (name === 'sort') return !args.some((a) => /^-\w*o/.test(a))
  if (name === 'uniq' || name === 'tree') return !args.some((a) => /^-\w*o/.test(a)) && (name === 'tree' || args.filter((a) => !a.startsWith('-')).length < 2)
  if (name === 'date') return !args.some((a) => /^-\w*[sf]/.test(a) || /^--set/.test(a) || /^\d/.test(a))
  if (name === 'git') return GIT.has(args[args[0] === '-C' ? 2 : 0] ?? '') && !args.some((a) => /^-\w*O/.test(a))
  return SAFE.has(name!)
}

/**
 * 把本机的项目克隆一份到自己的文件夹里。沙箱不让写 .git/config，这一步必须在沙箱外跑，又每次都要用，所以直接放行。
 * 只认 `git clone <绝对路径> [文件夹]`：带别的参数或别的地址格式都可能执行其他程序。
 */
export function isOwnCopy(command: string, home: string, cwd = home): boolean {
  if (/[`$\\;&|<>(){}[\]*?!#\n]/.test(command.trim())) return false
  const [git, clone, from, to, ...rest] = (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^(["'])(.*)\1$/, '$2'))
  if (git !== 'git' || clone !== 'clone' || rest.length || !from || !/^~?\//.test(from) || to?.startsWith('-')) return false
  const target = resolve(cwd, to ?? basename(from, '.git'))
  return target !== resolve(home) && inside(home, target)
}
