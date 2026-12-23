// 本机快速安装：不签名、不打 dmg，只打当前架构的 .app，直接替换 /Applications 里的版本。
// 连哪个站点由 VITE_DESKTOP_SERVER 决定，默认是本机的 http://localhost:8787。
// 用法：VITE_DESKTOP_SERVER=https://chat.example.com pnpm --filter @agent-im/desktop local
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { arch } from 'node:os'
import { join } from 'node:path'

const app = 'WhatsAgent.app'
const built = join('release', arch() === 'arm64' ? 'mac-arm64' : 'mac', app)
if (!existsSync(built)) throw new Error(`没找到打包结果：${built}`)
const target = join('/Applications', app)

function running() {
  try {
    execFileSync('pgrep', ['-f', `^${target}/Contents/MacOS/`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// 先退出正在运行的客户端，否则替换后还是旧进程
if (running()) {
  try {
    execFileSync('osascript', ['-e', 'quit app "WhatsAgent"'])
  } catch {}
}
// 等旧进程完全退出（最多 10 秒），否则 open 会直接激活那个正在退出的进程
for (let i = 0; i < 40 && running(); i++) execFileSync('sleep', ['0.25'])
rmSync(target, { recursive: true, force: true })
execFileSync('ditto', [built, target])
// 偶尔 open 会报 -609（系统还没反应过来）：稍等重试
for (let i = 0; ; i++) {
  try {
    execFileSync('open', [target], { stdio: 'ignore' })
    break
  } catch (e) {
    if (i >= 10) throw e
    execFileSync('sleep', ['0.5'])
  }
}
console.log(`已安装并启动：${target}`)
