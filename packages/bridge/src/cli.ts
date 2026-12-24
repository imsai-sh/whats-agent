import { execFile } from 'node:child_process'
import { existsSync, rmSync, statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { isBridge, isGateway, VENDORS, type LocalAgent } from '@agent-im/protocol'
import { Bridge, Store } from './index.ts'
import { enroll, leave, Machine, readJoined } from './machine.ts'

/**
 * 不装桌面端时，在终端里运行 Bridge。
 * 云服务器上装的是打包成一个文件的它（plugins/install.sh）：登记过的机器由主人在客户端里开关上面的 Agent。
 */

/** 打包后正在运行的文件。从源码运行时没有 */
const program = import.meta.filename.endsWith('.ts') ? undefined : import.meta.filename
const ME = program ? 'whatsagent' : 'node packages/bridge/src/cli.ts'
const USAGE = program
  ? `用法：
  ${ME} status    登记在哪个站点、上面有哪些 Agent
  ${ME} run       在前台运行。装成系统服务后不用自己运行
  ${ME} leave     退出 WhatsAgent，从这台服务器接进来的 Bot 都会断开`
  : `用法：
  ${ME} scan
  ${ME} connect --server <地址> --code <接入码> --vendor claude|codex|antigravity|dsh|workbuddy
  ${ME} connect --server <地址> --code <接入码> --vendor openclaw|hermes --id <扫描到的 ID>
  ${ME} run
  ${ME} list
  ${ME} disconnect <Agent ID>
  ${ME} join --server <地址> --code <安装命令末尾的码>
  ${ME} status
  ${ME} leave`

/** 告诉 systemd 换好了新版，马上重启。见 plugins/install.sh */
const RESTART = 75

/** 数据不放在默认位置时，各家用哪个环境变量指过去 */
const HOMES = [
  // 它的网页版正在用哪份就用哪份，默认位置有没有都一样
  { name: /^dsh$/, key: 'DSH_HOME' },
  // Gateway 也会用它指向某一个 Profile，所以只在默认位置没有时才听它的
  { name: /^openclaw/, key: 'OPENCLAW_STATE_DIR', usual: '.openclaw' },
  { name: /^hermes$/, key: 'HERMES_HOME', usual: '.hermes' },
]

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { server: { type: 'string' }, code: { type: 'string' }, vendor: { type: 'string' }, id: { type: 'string' } },
})
const root = join(homedir(), '.agent-im')
const machineFile = process.env.AGENT_IM_MACHINE_FILE ?? join(root, 'machine.json')
const store = new Store(process.env.AGENT_IM_BRIDGE_FILE ?? join(root, 'bridge.json'))
const plugins = join(root, 'plugins')
const log = (m: string) => console.log(new Date().toLocaleTimeString(), m)
const joined = readJoined(machineFile)
let machine: Machine | undefined
const bridge = new Bridge({ store, log, onChange: () => machine?.changed(), ...(joined ? { plugins } : {}) })

switch (positionals[0]) {
  case 'connect': {
    managed()
    const { server, code, vendor, id } = values
    if (!server || !code || !isGateway(vendor)) fail(USAGE)
    const { agentId, note } = await bridge.connect({ server, code, vendor: vendor as LocalAgent['vendor'], id }).catch((e) => fail(e.message))
    const bot = bridge.list().find((b) => b.agentId === agentId)
    await bridge.stop()
    console.log(bot ? `已接入「${bot.name}」，它的文件夹是 ${bot.dir}。现在运行 run 让它上线。` : (note ?? '已接入，Gateway 重启后上线。'))
    break
  }
  case 'scan':
    for (const a of await bridge.scan(values.server ?? 'http://localhost')) console.log(`${VENDORS[a.vendor].label}${isBridge(a.vendor) ? '' : `  ${a.name}（--id ${a.id}）`}`)
    break
  case 'run':
    // 移除后服务会再启动一次，这时正常退出，systemd 才不会一直重试
    if (!store.bots.length && !joined) fail(`还没有接入任何 Agent。\n${USAGE}`, program ? 0 : 1)
    if (joined) await serve()
    else {
      bridge.start()
      console.log(`Bridge 已启动：${store.bots.map((b) => b.name).join('、')}。按 Ctrl+C 退出。`)
      for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => void bridge.stop().then(() => process.exit(0)))
    }
    break
  case 'list':
    for (const b of store.bots) console.log(`${b.agentId}  ${b.name}（${VENDORS[b.vendor].label}）  ${b.dir}  ${b.server}`)
    break
  case 'disconnect':
    managed()
    if (!positionals[1]) fail(USAGE)
    await bridge.disconnect(positionals[1])
    break
  case 'join': {
    if (!values.server || !URL.canParse(values.server)) fail(USAGE)
    const server = values.server.replace(/\/+$/, '')
    // 重新运行安装命令只是更新程序。主人在客户端里移除过的，当作没登记过
    if (joined && (await stillJoined())) {
      if (joined.server !== server) fail(`这台服务器登记在 ${new URL(joined.server).host}。要换到这里，请先运行 ${ME} leave`)
      console.log('这台服务器已经登记过，保留原来的设置。')
      break
    }
    if (!values.code) fail(USAGE)
    console.log(`已登记，名字是「${await enroll(fetch, machineFile, server, values.code).catch((e) => fail(e.message))}」。`)
    break
  }
  case 'status': {
    if (!joined) fail('这台服务器还没有登记。请在 WhatsAgent 里点「＋ → 添加服务器」，复制安装命令过来运行。')
    console.log(`登记在 ${joined.server}\n`)
    const found = await bridge.scan(joined.server)
    if (!found.length) console.log('没找到 Agent。装好并登录后会自动出现，不用重新安装。')
    for (const a of found) {
      const on = isBridge(a.vendor) ? store.bots.some((b) => b.vendor === a.vendor && !b.disabled) : !!a.agentId
      console.log(`${on ? '●' : '○'} ${VENDORS[a.vendor].label}${isBridge(a.vendor) ? '' : `  ${a.name}`}`)
    }
    if (found.length) console.log('\n● 已启用  ○ 未启用。在 WhatsAgent 的「通讯录」里开关。')
    break
  }
  case 'leave':
    if (!joined) fail('这台服务器没有登记过。')
    await leave(fetch, joined).catch((e) => fail(e.message))
    rmSync(machineFile, { force: true })
    console.log('已退出。Bot 自己文件夹里的东西还留在 ~/.agent-im/bots。')
    break
  case 'help':
    console.log(USAGE)
    break
  default:
    fail(USAGE)
}

/** 以常驻服务运行，直到被移除或该换新版 */
async function serve() {
  await followShellEnv()
  const stop = new AbortController()
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => stop.abort())
  machine = new Machine({ joined: joined!, bridge, plugins, log, ...(program ? { program } : {}) })
  bridge.start()
  log(`已启动，连接 ${joined!.server}`)
  const why = await machine.run(stop.signal)
  if (why === 'removed') {
    log('这台服务器已经从 WhatsAgent 里移除，不再运行')
    rmSync(machineFile, { force: true })
  }
  // 先告诉服务器任务停了，最多等 5 秒
  await Promise.race([bridge.stop(), new Promise((r) => setTimeout(r, 5000))])
  process.exit(why === 'updated' ? RESTART : 0)
}

/**
 * 系统服务拿不到终端里的环境变量，而服务器上的模型密钥和代理地址多半写在 .bashrc 里。
 * 服务自己有的不覆盖，PATH 除外。常有人装好以后才来填密钥、装 Agent，所以文件一改就重读。
 */
async function followShellEnv() {
  const own = { ...process.env }
  const files = ['.bashrc', '.bash_profile', '.bash_login', '.profile', '.zshenv', '.zprofile', '.zshrc', '.config/fish/config.fish'].map((f) => join(homedir(), f))
  const stamp = () => files.map((f) => statSync(f, { throwIfNoEntry: false })?.mtimeMs).join()
  let seen = stamp()
  let loaded: Record<string, string> = {}
  const apply = (next: Record<string, string>) => {
    for (const key of Object.keys(loaded)) if (!(key in next)) delete process.env[key]
    Object.assign(process.env, (loaded = next))
    // OpenClaw 这类用 Node 写的命令要找得到 node。用户自己没装时用我们带的
    process.env.PATH = [next.PATH ?? own.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter)
  }
  apply(await shellEnv(own))
  await findHomes()
  setInterval(async () => {
    await findHomes()
    const now = stamp()
    if (now === seen) return
    seen = now
    const next = await shellEnv(own)
    // 没读出来（文件正改到一半），留着原来的
    if (!Object.keys(next).length) return
    apply(next)
    log('终端里的环境变量变了，已重新读取')
  }, 5000).unref()
}

/**
 * 云厂商预装的 Agent 常把数据放在别处，位置只写在它自己的系统服务里（阿里云的 DeepSeek Harness 镜像就是），
 * 不带上就找不到它的登录信息。从同一个用户正在运行的进程里认出来，只取上面这几个变量。
 */
async function findHomes() {
  const missing = HOMES.filter((h) => !process.env[h.key] && !(h.usual && existsSync(join(homedir(), h.usual))))
  if (process.platform !== 'linux' || !missing.length) return
  for (const pid of (await readdir('/proc')).filter((f) => /^\d+$/.test(f))) {
    try {
      if ((await stat(`/proc/${pid}`)).uid !== process.getuid!()) continue
      const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').slice(0, 3).map((a) => basename(a))
      const home = missing.find((h) => args.some((a) => h.name.test(a)))
      if (!home) continue
      const value = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0').find((v) => v.startsWith(`${home.key}=`))?.slice(home.key.length + 1)
      if (value) process.env[home.key] ??= value
    } catch {
      // 刚好退出了，或不让看
    }
  }
}

/** 登录 shell 比 own 多出来的环境变量 */
async function shellEnv(own: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const mark = '__ENV__'
  const out = await new Promise<string>((resolve) =>
    execFile(process.env.SHELL || '/bin/sh', ['-ilc', `printf ${mark}; env -0; printf ${mark}`], { timeout: 5000, env: own }, (_e, stdout) => resolve(stdout)).stdin?.end(),
  )
  const vars = (out.split(mark)[1]?.split('\0') ?? []).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const)
  return Object.fromEntries(vars.filter(([key]) => key && (key === 'PATH' || !(key in own))))
}

async function stillJoined() {
  const r = await fetch(`${joined!.server}/api/machine/check`, { headers: { Authorization: `Bearer ${joined!.token}` } }).catch((e: Error) => fail(`连不上 ${joined!.server}：${e.message}`))
  return r.status !== 401
}

/** 登记过的机器由常驻服务管着 Bot，这里再改会互相覆盖 */
function managed() {
  if (joined) fail('这台服务器上的 Agent 请在 WhatsAgent 的「通讯录」里开关。')
}

function fail(message: string, code = 1): never {
  console.error(message)
  process.exit(code)
}
