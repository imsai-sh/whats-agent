import { execFile, type SpawnOptions } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

const win = process.platform === 'win32'

/** 从桌面图标启动的应用拿不到终端里的 PATH，所以问一次登录 shell */
let shellPath: Promise<string> | undefined
function loginPath(): Promise<string> {
  return (shellPath ??= new Promise((resolve) => {
    if (win) return resolve('')
    const mark = '__PATH__'
    execFile(process.env.SHELL || '/bin/sh', ['-ilc', `printf '${mark}%s${mark}' "$PATH"`], { timeout: 5000 }, (_e, out) => resolve(out?.split(mark)[1] ?? ''))
  }))
}

async function searchPath(): Promise<string> {
  const usual = win
    ? [join(process.env.APPDATA ?? '', 'npm'), join(homedir(), '.local/bin')]
    : [join(homedir(), '.local/bin'), join(homedir(), '.bun/bin'), join(homedir(), '.npm-global/bin'), '/opt/homebrew/bin', '/usr/local/bin']
  // 放最前面：Orca 装在系统路径上的链接可能是坏的，用 App 里那份
  const orca = win ? '' : '/Applications/Orca.app/Contents/Resources/bin'
  const all = [orca, process.env.PATH ?? '', await loginPath(), ...usual].flatMap((p) => p.split(delimiter)).filter(Boolean)
  return [...new Set(all)].join(delimiter)
}

/** 找到命令的完整路径。没装就返回 undefined。桌面 App 直接给完整路径 */
export async function find(command: string): Promise<string | undefined> {
  if (isAbsolute(command)) return access(command).then(() => command, () => undefined)
  const names = win ? [`${command}.exe`, `${command}.cmd`] : [command]
  for (const dir of (await searchPath()).split(delimiter)) {
    for (const name of names) {
      const file = join(dir, name)
      if (await access(file, constants.X_OK).then(() => true, () => false)) return file
    }
  }
}

export async function locate(command: string, product: string): Promise<string> {
  const path = await find(command)
  if (!path) throw new Error(`这台电脑上没有找到 ${product}（${command} 命令），请先安装并登录`)
  return path
}

/** 子进程的环境：补全 PATH，去掉"我正跑在 Claude Code 里"的标记，否则它会拒绝嵌套启动 */
export async function childEnv(): Promise<NodeJS.ProcessEnv> {
  const { CLAUDECODE: _a, CLAUDE_CODE_ENTRYPOINT: _b, ...env } = process.env
  return { ...env, PATH: await searchPath() }
}

/** Windows 上 npm 装的命令是 .cmd 脚本，只能通过 shell 启动 */
export const spawnArgs = (path: string, args: string[], options: SpawnOptions): [string, string[], SpawnOptions] =>
  /\.cmd$/i.test(path) ? [`"${path}"`, args, { ...options, shell: true }] : [path, args, options]
