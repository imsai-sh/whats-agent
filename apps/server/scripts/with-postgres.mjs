/**
 * 准备好 PostgreSQL 再运行后面的命令，把连接串放进 DATABASE_URL。
 *   node scripts/with-postgres.mjs [--temp] <命令> [参数…]
 * 已经设置了 DATABASE_URL 就直接用；否则用本机安装的 PostgreSQL 起一个只给这个项目用的实例：
 * 平时放在 .data/pg，数据会保留；--temp 放在临时目录，用完即删（测试用）。
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const args = process.argv.slice(2)
const temp = args[0] === '--temp' && !!args.shift()
const env = { ...process.env }
let cleanup = async () => {}

// 测试会清空数据，所以只认专门的 TEST_DATABASE_URL，不碰 DATABASE_URL 指向的库
if (temp && env.TEST_DATABASE_URL) env.DATABASE_URL = env.TEST_DATABASE_URL
else if (temp || !env.DATABASE_URL) {
  try {
    execFileSync('initdb', ['--version'], { stdio: 'ignore' })
  } catch {
    console.error('没有找到 PostgreSQL。请安装（macOS：brew install postgresql@17），或设置 DATABASE_URL 使用现有的数据库。')
    process.exit(1)
  }
  const dir = temp ? mkdtempSync(join(tmpdir(), 'agent-im-pg-')) : fileURLToPath(new URL('../.data/pg', import.meta.url))
  if (!existsSync(join(dir, 'PG_VERSION'))) {
    mkdirSync(dir, { recursive: true })
    execFileSync('initdb', ['-D', dir, '-U', 'agentim', '-A', 'trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore' })
  }
  const port = await freePort()
  // 只监听本机。测试实例不需要掉电安全，关掉落盘能快很多
  const fast = temp ? ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'] : []
  const server = spawn('postgres', ['-D', dir, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=', ...fast], {
    stdio: ['ignore', 'ignore', 'pipe'],
    // 自成一组：按 Ctrl+C 时先让服务自己退出，再停数据库
    detached: true,
    // macOS 上没设语言环境时 PostgreSQL 会拒绝启动
    env: { ...process.env, LC_ALL: 'C' },
  })
  let log = ''
  server.stderr.on('data', (d) => (log = (log + d).slice(-4000)))
  const exited = new Promise((resolve) => server.once('exit', resolve))
  cleanup = async () => {
    server.kill('SIGINT')
    await exited
    if (temp) rmSync(dir, { recursive: true, force: true })
  }
  env.DATABASE_URL = `postgres://agentim@127.0.0.1:${port}/postgres`
  if (!(await ready(env.DATABASE_URL, server))) {
    console.error('PostgreSQL 启动失败：\n' + log)
    await cleanup()
    process.exit(1)
  }
}

const child = spawn(args[0], args.slice(1), { stdio: 'inherit', env })
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
child.once('error', async (e) => {
  console.error(e.message)
  await cleanup()
  process.exit(1)
})
child.once('exit', async (code) => {
  await cleanup()
  process.exit(code ?? 1)
})

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

async function ready(url, server) {
  for (let i = 0; i < 100 && server.exitCode === null; i++) {
    const client = new pg.Client(url)
    try {
      await client.connect()
      await client.end()
      return true
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  return false
}
