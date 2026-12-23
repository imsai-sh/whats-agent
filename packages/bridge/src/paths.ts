import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 解开软链接后的真实位置。文件还不存在时，看它要建在哪个文件夹里 */
function real(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    // 指向不存在的地方的软链接：写它等于写到别处去，当作在外面
    if (lstatSync(path, { throwIfNoEntry: false })) return sep
    const up = dirname(path)
    return up === path ? path : join(real(up), basename(path))
  }
}

const within = (rel: string) => rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)

export const inside = (dir: string, path: string) => within(relative(real(dir), real(resolve(dir, path))))

/** 显示给人看的路径：自己文件夹里的用相对路径，外面的把家目录缩成 ~ */
export function shown(dir: string, path: string): string {
  const rel = relative(dir, resolve(dir, path))
  if (within(rel)) return rel || '.'
  return path.startsWith(homedir() + sep) ? '~' + path.slice(homedir().length) : path
}
