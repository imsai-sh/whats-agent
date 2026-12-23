import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { isBridge, isGateway, VENDORS, type LocalAgent } from '@agent-im/protocol'
import { Bridge, Store } from './index.ts'

/** 不装桌面端时，在终端里运行 Bridge */

const USAGE = `用法：
  node packages/bridge/src/cli.ts scan
  node packages/bridge/src/cli.ts connect --server <地址> --code <接入码> --vendor claude|codex|antigravity|dsh|workbuddy
  node packages/bridge/src/cli.ts connect --server <地址> --code <接入码> --vendor openclaw|hermes --id <扫描到的 ID>
  node packages/bridge/src/cli.ts run
  node packages/bridge/src/cli.ts list
  node packages/bridge/src/cli.ts disconnect <Agent ID>`

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { server: { type: 'string' }, code: { type: 'string' }, vendor: { type: 'string' }, id: { type: 'string' } },
})
const store = new Store(process.env.AGENT_IM_BRIDGE_FILE ?? join(homedir(), '.agent-im/bridge.json'))
const bridge = new Bridge({ store, log: (m) => console.log(new Date().toLocaleTimeString(), m) })

switch (positionals[0]) {
  case 'connect': {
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
    if (!store.bots.length) fail(`还没有接入任何 Agent。\n${USAGE}`)
    bridge.start()
    console.log(`Bridge 已启动：${store.bots.map((b) => b.name).join('、')}。按 Ctrl+C 退出。`)
    for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => void bridge.stop().then(() => process.exit(0)))
    break
  case 'list':
    for (const b of store.bots) console.log(`${b.agentId}  ${b.name}（${VENDORS[b.vendor].label}）  ${b.dir}  ${b.server}`)
    break
  case 'disconnect':
    if (!positionals[1]) fail(USAGE)
    await bridge.disconnect(positionals[1])
    break
  default:
    fail(USAGE)
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}
