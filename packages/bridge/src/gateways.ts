import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { GatewayVendor, LocalAgent } from '@agent-im/protocol'
import { childEnv, find, locate, spawnArgs } from './exec.ts'
import { Im, pair, type Account, type Fetch } from './im.ts'

/**
 * OpenClaw、Hermes 里的 Bot。它们有自己常驻的 Gateway，消息由我们的插件在里面收发，不归 Bridge 驱动。
 * 这里只做三件事：找到它们，装插件并配对，插件有新版本时更新。
 */
interface GatewayBot {
  vendor: GatewayVendor
  id: string
  name: string
  /** OpenClaw 的状态目录，或 Hermes 的 Profile 目录 */
  home: string
  /** 插件从这里读令牌 */
  pairing: string
}

/** 只看文件夹名和 IDENTITY.md 里的名字，不打开配置和密钥 */
async function discover(): Promise<GatewayBot[]> {
  const claw = process.env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw')
  const hermes = process.env.HERMES_HOME || join(homedir(), '.hermes')
  const [hasClaw, hasHermes] = await Promise.all([find('openclaw'), find('hermes')])
  const bots: GatewayBot[] = []
  if (hasClaw) {
    for (const id of await folders(join(claw, 'agents'))) {
      // 和插件认的 ID 一致
      if (!/^[a-z0-9_-]+$/.test(id)) continue
      const name = (await identity(join(claw, id === 'main' ? 'workspace' : `workspace-${id}`))) ?? (id === 'main' ? 'OpenClaw' : id)
      bots.push({ vendor: 'openclaw', id, name, home: claw, pairing: join(claw, 'agent-im', `${id}.json`) })
    }
  }
  if (hasHermes) {
    const profiles = (await folders(join(hermes, 'profiles'))).map((id) => ({ id, name: id, home: join(hermes, 'profiles', id) }))
    for (const p of [{ id: 'default', name: 'Hermes', home: hermes }, ...profiles]) {
      if (await exists(join(p.home, 'config.yaml'))) bots.push({ vendor: 'hermes', ...p, pairing: join(p.home, 'agent-im.json') })
    }
  }
  return bots
}

export async function scanGateways(server: string): Promise<LocalAgent[]> {
  return Promise.all(
    (await discover()).map(async (bot) => {
      const { vendor, id, name } = bot
      const paired = await readPairing(bot)
      const site = paired && URL.parse(paired.mcp_url)
      return { vendor, id, name, ...(!site ? {} : site.origin === new URL(server).origin ? { agentId: paired.agent_id } : { elsewhere: site.host }) }
    }),
  )
}

/** 接在当前站点上、但插件比我们带的旧的。同一个 OpenClaw 里的 Bot 共用一份插件，只列一个 */
export async function outdatedGateways(server: string, plugins: string): Promise<LocalAgent[]> {
  const found = await Promise.all(
    (await discover()).map(async (bot) => {
      const paired = await readPairing(bot)
      if (!paired || URL.parse(paired.mcp_url)?.origin !== new URL(server).origin) return
      const [now, latest] = await Promise.all([pluginVersion(bot.vendor, installed(bot)), pluginVersion(bot.vendor, join(plugins, bot.vendor))])
      if (now && latest && now.localeCompare(latest, 'en', { numeric: true }) < 0) return bot
    }),
  )
  const old = found.filter((b) => b !== undefined)
  return old.filter((b, i) => b.vendor !== 'openclaw' || old.findIndex((x) => x.vendor === 'openclaw') === i).map(({ vendor, id, name }) => ({ vendor, id, name }))
}

/** 更新插件并重启 Gateway。身份和聊天记录都不变 */
export async function updateGateway(input: { fetch: Fetch; vendor: GatewayVendor; id: string; plugins: string }): Promise<{ note?: string }> {
  const bot = await pick(input.vendor, input.id)
  const paired = await readPairing(bot)
  if (!paired) throw new Error('它还没有接入')
  await installPlugin(bot, input.plugins)
  return finish(bot, input.fetch, { server: new URL(paired.mcp_url).origin, token: paired.token, agentId: paired.agent_id, name: bot.name })
}

/** plugins：仓库里的 plugins 文件夹。返回 note 时还差一步，要主人自己做 */
export async function attachGateway(input: { fetch: Fetch; server: string; code: string; vendor: GatewayVendor; id: string; plugins: string }): Promise<{ agentId: string; note?: string }> {
  const bot = await pick(input.vendor, input.id)
  await installPlugin(bot, input.plugins)
  const account = await pair(input.fetch, input.server, input.code, bot.vendor)
  await mkdir(dirname(bot.pairing), { recursive: true, mode: 0o700 })
  // 之前接过别的站点：留一份备份，想换回去时改个名就行
  await rename(bot.pairing, `${bot.pairing}.${Date.now()}.bak`).catch(() => {})
  await writeFile(bot.pairing, JSON.stringify({ token: account.token, agent_id: account.agentId, name: account.name, mcp_url: `${account.server}/mcp` }), { mode: 0o600, flag: 'wx' })
  return { agentId: account.agentId, ...(await finish(bot, input.fetch, account)) }
}

/** 插件和配对都好了，剩下的没成也不算失败，告诉主人就行 */
async function finish(bot: GatewayBot, fetch: Fetch, account: Account): Promise<{ note?: string }> {
  const notes = [
    await registerOwner(bot, fetch, account).then(() => '', () => '没能把你登记成 OpenClaw 的主人，在这里还不能让它安排定时任务。更新或重新接入时会再试。'),
    await restart(bot),
  ].filter(Boolean)
  return notes.length ? { note: notes.join('\n\n') } : {}
}

async function pick(vendor: GatewayVendor, id: string): Promise<GatewayBot> {
  const bot = (await discover()).find((b) => b.vendor === vendor && b.id === id)
  if (!bot) throw new Error('这台电脑上找不到它了，请重新扫描')
  return bot
}

const readPairing = (bot: GatewayBot) =>
  readFile(bot.pairing, 'utf8').then((s) => JSON.parse(s) as { token: string; agent_id: string; mcp_url: string }, () => undefined)

const installed = (bot: GatewayBot) => join(bot.home, bot.vendor === 'openclaw' ? 'extensions/agent-im' : 'plugins/agent-im')

async function pluginVersion(vendor: GatewayVendor, dir: string): Promise<string | undefined> {
  const text = await readFile(join(dir, vendor === 'openclaw' ? 'package.json' : 'plugin.yaml'), 'utf8').catch(() => '')
  return text.match(/^\s*"?version"?: *"?([\d.]+)/m)?.[1]
}

/** 安装和更新是同一件事 */
async function installPlugin(bot: GatewayBot, plugins: string) {
  const source = join(plugins, bot.vendor)
  if (bot.vendor === 'openclaw') {
    // 非交互安装本地插件要写明来源可信：装的就是我们自己的插件
    await command(bot, ['plugins', 'install', source, '--force', '--accept-capabilities'])
    await command(bot, ['config', 'set', `channels.agent-im.accounts.${bot.id}.enabled`, 'true'])
  } else {
    await rm(installed(bot), { recursive: true, force: true })
    await cp(source, installed(bot), { recursive: true })
    await command(bot, ['plugins', 'enable', 'agent-im', '--no-allow-tool-override'])
  }
}

/** 告诉 OpenClaw 谁是主人，不然它不让主人在 WhatsAgent 里安排定时任务。只加这一个人，不动其他渠道的 */
async function registerOwner(bot: GatewayBot, fetch: Fetch, account: Account) {
  if (bot.vendor !== 'openclaw') return
  const conversations = await new Im(fetch, account).call<{ members: { id: string; is_your_owner?: boolean }[] }[]>('list_conversations')
  const owner = conversations.flatMap((c) => c.members).find((m) => m.is_your_owner)
  if (!owner) return
  const owners: string[] = JSON.parse((await command(bot, ['config', 'get', 'commands', '--json'])) || '{}').ownerAllowFrom ?? []
  const id = `agent-im:${owner.id}`
  if (!owners.includes(id)) await command(bot, ['config', 'set', 'commands.ownerAllowFrom', JSON.stringify([...owners, id]), '--strict-json'])
}

/** 有会话正在进行时它会拒绝重启，不强行打断 */
function restart(bot: GatewayBot): Promise<string> {
  // 没装后台服务的 Hermes 默认会在这个进程里一直跑下去，等超时又被我们关掉；--detach 让它自己到后台去
  return command(bot, ['gateway', 'restart', ...(bot.vendor === 'hermes' ? ['--detach'] : [])]).then(
    () => '',
    (e: Error) =>
      /live session/.test(e.message)
        ? `插件装好了。${bot.name} 正在干活，没有打断它。等它忙完，请在终端里运行 ${bot.vendor} gateway restart，重启后就能在这里聊天。`
        : `插件装好了，但 Gateway 没能自动重启。请在终端里运行 ${bot.vendor} gateway restart；从没启动过就运行 ${bot.vendor} gateway run。`,
  )
}

async function command(bot: GatewayBot, args: string[]) {
  const path = await locate(bot.vendor, bot.vendor === 'openclaw' ? 'OpenClaw' : 'Hermes')
  const env = { ...(await childEnv()), [bot.vendor === 'openclaw' ? 'OPENCLAW_STATE_DIR' : 'HERMES_HOME']: bot.home }
  const [file, argv, options] = spawnArgs(path, args, { env, windowsHide: true })
  return new Promise<string>((resolve, reject) =>
    execFile(file, argv, { ...options, timeout: 120_000 } as object, (e, stdout, stderr) => (e ? reject(new Error(String(stderr).trim().slice(-400) || e.message)) : resolve(String(stdout).trim()))).stdin?.end(),
  )
}

const exists = (path: string) => access(path, constants.F_OK).then(() => true, () => false)

const folders = async (dir: string) =>
  (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort()

/** OpenClaw 在 IDENTITY.md 里给自己起的名字，如「- **Name:** Molty」。没填的只有提示语 */
async function identity(workspace: string): Promise<string | undefined> {
  const text = await readFile(join(workspace, 'IDENTITY.md'), 'utf8').catch(() => '')
  const name = text.match(/^[ \t*-]*name\**[ \t]*:[ \t]*\**[ \t]*([^\s*].*?)[ \t*]*$/im)?.[1]
  return name && name.length <= 40 && !/^[_(]/.test(name) ? name : undefined
}
