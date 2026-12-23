import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Engine } from './engine.ts'
import { find } from './exec.ts'
import { sleep } from './im.ts'
import { inside } from './paths.ts'

const FRESH_MS = 10 * 60_000

/** 主人最近在本机 Agent 里用过的 git 项目。这样他说个项目名，Bot 就知道在哪，不用先选文件夹 */
export class Projects {
  private engines: Engine[]
  /** Bot 自己的文件夹，里面的副本不算主人的项目 */
  private exclude: string
  private list: string[] = []
  private at = 0
  private loading: Promise<void> | undefined

  constructor(engines: Engine[], exclude: string) {
    this.engines = engines
    this.exclude = exclude
  }

  /** 先给手头有的，过期了在后台更新。第一次最多等 5 秒 */
  async recent(): Promise<string[]> {
    if (Date.now() - this.at > FRESH_MS) this.loading ??= this.load().finally(() => (this.loading = undefined))
    if (!this.at) await Promise.race([this.loading, sleep(5000)])
    return this.list
  }

  private async load() {
    const latest = new Map<string, number>()
    await Promise.all(
      this.engines.map(async (e) => {
        if (!(await find(e.command))) return
        for (const { dir, at } of await e.folders().catch(() => [])) {
          const root = gitRoot(dir)
          if (root && root !== homedir() && !inside(this.exclude, root)) latest.set(root, Math.max(at, latest.get(root) ?? 0))
        }
      }),
    )
    this.list = [...latest].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([dir]) => dir)
    this.at = Date.now()
  }
}

/** 所在的 git 项目。在 worktree 里时，返回主仓库的位置 */
export function gitRoot(dir: string): string | undefined {
  for (let d = dir; ; d = dirname(d)) {
    const git = join(d, '.git')
    const stat = statSync(git, { throwIfNoEntry: false })
    if (stat?.isDirectory()) return d
    if (stat) return readFileSync(git, 'utf8').match(/^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/]/)?.[1] ?? d
    if (dirname(d) === d) return
  }
}
