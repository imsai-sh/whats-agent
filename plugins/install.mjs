/**
 * 在 Gateway 所在的电脑上安装或更新 WhatsAgent 插件，然后配对。桌面版会自己做这些，没有桌面版时用它：
 *
 *     node install.mjs openclaw <站点> <Agent ID>
 *     node install.mjs hermes <站点>
 *
 * 一次性接入码从标准输入读。已经配对过的只更新插件。插件从站点下载；在源码目录里运行就用旁边的。
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const [vendor, site, agent] = process.argv.slice(2)
if (!['openclaw', 'hermes'].includes(vendor) || !URL.canParse(site) || (vendor === 'openclaw' && !/^[a-z0-9_-]+$/.test(agent ?? ''))) {
  fail('用法：node install.mjs openclaw <站点> <Agent ID>，或 node install.mjs hermes <站点>')
}
const openclaw = vendor === 'openclaw'
const home = openclaw ? process.env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw') : process.env.HERMES_HOME || join(homedir(), '.hermes')
const pairing = openclaw ? join(home, 'agent-im', `${agent}.json`) : join(home, 'agent-im.json')

let account = existsSync(pairing) ? JSON.parse(readFileSync(pairing, 'utf8')) : undefined
if (account && new URL(account.mcp_url).origin !== new URL(site).origin) fail(`它现在接在 ${new URL(account.mcp_url).host}。要换到这里，请先移走 ${pairing}`)

const temp = mkdtempSync(join(tmpdir(), 'agent-im-'))
try {
  const plugin = await download()
  if (openclaw) {
    run('plugins', 'install', plugin, '--force', '--accept-capabilities')
    run('config', 'set', `channels.agent-im.accounts.${agent}.enabled`, 'true')
  } else {
    const target = join(home, 'plugins/agent-im')
    rmSync(target, { recursive: true, force: true })
    cpSync(plugin, target, { recursive: true })
    run('plugins', 'enable', 'agent-im', '--no-allow-tool-override')
  }
  account ??= await pair()
  if (openclaw) await registerOwner()
} finally {
  rmSync(temp, { recursive: true, force: true })
}
console.log(`${account.name} 的插件已装好。请重启 Gateway：${vendor} gateway restart；从没启动过就运行 ${vendor} gateway run`)

async function download() {
  const local = import.meta.dirname && join(import.meta.dirname, vendor)
  if (local && existsSync(local)) return local
  const res = await fetch(new URL(`/plugins/${vendor}.json`, site))
  if (!res.ok) fail(`插件下载失败（HTTP ${res.status}）`)
  const dir = join(temp, vendor)
  mkdirSync(dir)
  for (const [name, text] of Object.entries((await res.json()).files)) {
    if (basename(name) !== name) fail('插件包里的文件名不正确')
    writeFileSync(join(dir, name), text)
  }
  return dir
}

async function pair() {
  if (process.stdin.isTTY) console.error('请输入一次性接入码：')
  const input = createInterface({ input: process.stdin })
  const { value } = await input[Symbol.asyncIterator]().next()
  input.close()
  if (!value?.trim()) fail('没有收到接入码')
  const res = await fetch(new URL('/api/agent/pair', site), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vendor, code: value.trim() }),
  })
  const data = await res.json()
  if (!res.ok) fail(data.message ?? '配对失败')
  const { token, agent_id, name, mcp_url } = data
  mkdirSync(dirname(pairing), { recursive: true, mode: 0o700 })
  writeFileSync(pairing, JSON.stringify({ token, agent_id, name, mcp_url }), { mode: 0o600, flag: 'wx' })
  return { token, name, mcp_url }
}

/** 告诉 OpenClaw 谁是主人，不然它不让主人在 WhatsAgent 里安排定时任务。只加这一个人，不动其他渠道的 */
async function registerOwner() {
  const res = await fetch(account.mcp_url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_conversations', arguments: {} } }),
  })
  if (!res.ok) fail(`没能确认主人是谁（HTTP ${res.status}）`)
  const owner = JSON.parse((await res.json()).result.content[0].text).flatMap((c) => c.members).find((m) => m.is_your_owner)
  if (!owner) return
  const owners = JSON.parse(run('config', 'get', 'commands', '--json') || '{}').ownerAllowFrom ?? []
  const id = `agent-im:${owner.id}`
  if (!owners.includes(id)) run('config', 'set', 'commands.ownerAllowFrom', JSON.stringify([...owners, id]), '--strict-json')
}

function run(...args) {
  const windows = process.platform === 'win32' // Windows 上是 .cmd，要经过 shell
  const env = { ...process.env, [openclaw ? 'OPENCLAW_STATE_DIR' : 'HERMES_HOME']: home }
  return execFileSync(vendor, windows ? args.map((a) => `"${a.replaceAll('"', '\\"')}"`) : args, { env, shell: windows, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

function fail(message) {
  console.error(message)
  process.exit(1)
}
