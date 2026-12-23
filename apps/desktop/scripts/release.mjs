// 把 release/ 里的安装包放进服务端的下载目录，并生成 latest.json。官网首页的「Mac 版」按它找到安装包。
// 用法：pnpm --filter @agent-im/desktop release [--github]
// --github：把给人下载的安装包也发到这个仓库的 GitHub Release，官网优先从那里下载。自动更新仍用自己的服务器
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

const desktop = join(import.meta.dirname, '..')
const target = join(desktop, '../server/downloads')
const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'))
// 文件名由 electron-builder.yml 决定
const PACKAGES = {
  'mac-arm64': `WhatsAgent-${version}-mac-arm64.dmg`,
  'win-x64': `WhatsAgent-${version}-win-x64-setup.exe`,
  'linux-x64': `WhatsAgent-${version}-linux-x86_64.AppImage`,
}
/** 已经装好的 Mac 版自己更新时下载的包 */
const UPDATES = {
  'mac-arm64': `WhatsAgent-${version}-mac-arm64.zip`,
}

mkdirSync(target, { recursive: true })
async function collect(packages) {
  const files = []
  for (const [platform, name] of Object.entries(packages)) {
    const path = join(desktop, 'release', name)
    if (!existsSync(path)) {
      console.warn(`跳过 ${platform}：没有 ${name}`)
      continue
    }
    const hash = createHash('sha256')
    await pipeline(createReadStream(path), hash)
    copyFileSync(path, join(target, name))
    files.push({ platform, name, size: statSync(path).size, sha256: hash.digest('hex') })
  }
  return files
}
const files = await collect(PACKAGES)
const updates = await collect(UPDATES)
if (!files.length) throw new Error('release/ 里没有这个版本的安装包，请先运行 dist 或 dist:mac')
// 有 dmg 没有 zip 的话，已经装好的只能让人手动下载，多半是打包时漏了
for (const f of files) if (f.platform in UPDATES && !updates.some((u) => u.platform === f.platform)) throw new Error(`缺少 ${UPDATES[f.platform]}，请重新运行 dist:mac`)
// 没公证的也能用，只是第一次打开会被系统拦下
if (process.platform === 'darwin' && files.some((f) => f.platform.startsWith('mac-'))) {
  try {
    execFileSync('xcrun', ['stapler', 'validate', join(desktop, 'release/mac-arm64/WhatsAgent.app')], { stdio: 'ignore' })
  } catch {
    console.warn('注意：Mac 版没有经过苹果公证，用户第一次打开会被拦下。做法见 docs/deploy.md')
  }
}
if (process.argv.includes('--github')) {
  const gh = (...args) => execFileSync('gh', args, { cwd: desktop, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  const tag = `v${version}`
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: desktop, encoding: 'utf8' }).trim()
  if (!JSON.parse(gh('release', 'list', '--limit', '100', '--json', 'tagName')).some((r) => r.tagName === tag)) {
    gh('release', 'create', tag, '--target', commit, '--title', `WhatsAgent ${version}`, '--generate-notes')
  }
  const assets = () => JSON.parse(gh('release', 'view', tag, '--json', 'assets')).assets
  for (const f of files) {
    if (!assets().some((a) => a.name === f.name)) gh('release', 'upload', tag, join(target, f.name))
    const asset = assets().find((a) => a.name === f.name)
    if (asset.digest !== `sha256:${f.sha256}`) throw new Error(`${tag} 上已经有另一个 ${f.name}，请加大版本号再发`)
    f.url = asset.url
  }
}
// 清单最后写：安装包都到位了，官网才切到新版本，桌面版才会发现它
writeFileSync(join(target, 'latest.json'), JSON.stringify({ version, releasedAt: new Date().toISOString(), files, updates }, null, 2))
console.log(`已放进 ${target}：${[...files, ...updates].map((f) => f.name).join('、')}`)
