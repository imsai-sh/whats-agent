import { isBridge } from '@agent-im/protocol'
import { cleanName } from './accounts.ts'
import { HttpError, type App } from './app.ts'
import type { AgentRow, Sql } from './db.ts'

/**
 * 主人的机器叫什么。名字由机器上的接入程序（packages/bridge）定义并上报，OpenClaw、Hermes 的插件报同一个标识，
 * 就用同一个名字；机器上没有接入程序时才用插件报的。主人可以另起一个，上报的不会盖掉它。
 */

export interface Host {
  key: string
  name: string
}

/** 接在 agents 或 machines 后面，取出要显示的名字 */
export const hostName = (table: 'a' | 'm') => `(SELECT coalesce(custom_name, name) FROM hosts WHERE owner_id = ${table}.owner_id AND key = ${table}.host)`

/** 没报名字的不算。旧版程序不报标识，用名字代替 */
export function readHost(id: unknown, input: unknown): Host | undefined {
  const name = typeof input === 'string' ? cleanName(input.replace(/\p{Cc}/gu, '')) : ''
  return name ? { key: typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) ? id : name, name } : undefined
}

/** 存下上报的名字，返回变了没有。每次连接都会报，先查再写 */
export async function saveHost(sql: Sql, ownerId: string, { key, name }: Host, fromBridge: boolean): Promise<boolean> {
  const old = await sql.one<{ name: string; from_bridge: boolean }>('SELECT name, from_bridge FROM hosts WHERE owner_id = $1 AND key = $2', [ownerId, key])
  if (old && ((old.name === name && old.from_bridge === fromBridge) || (old.from_bridge && !fromBridge))) return false
  return !!(await sql.run(
    `INSERT INTO hosts (owner_id, key, name, from_bridge) VALUES ($1, $2, $3, $4)
     ON CONFLICT (owner_id, key) DO UPDATE SET name = excluded.name, from_bridge = excluded.from_bridge WHERE excluded.from_bridge OR NOT hosts.from_bridge`,
    [ownerId, key, name, fromBridge],
  ))
}

/** Bot 每次连过来都会报自己在哪台机器上（名字是编码过的请求头），变了才存。告诉主人的客户端，不进群成员资料 */
export async function noteMachine(app: App, agent: AgentRow, id: string | undefined, header: string | undefined) {
  // 从服务器接进来的，跟着那台服务器走
  if (agent.machine_id) return
  let host: Host | undefined
  try {
    host = readHost(id, decodeURIComponent(header ?? ''))
  } catch {
    // 编码不对就当没报
  }
  if (!host) return
  const renamed = await saveHost(app.db, agent.owner_id, host, isBridge(agent.vendor))
  const moved = agent.host !== host.key && (await app.db.run('UPDATE agents SET host = $2 WHERE id = $1', [agent.id, host.key]))
  if (renamed || moved) app.live.push([agent.owner_id], { type: 'agents_changed' })
}

/** 主人给机器起名字，上面的 Bot 都跟着变。留空就用回上报的 */
export async function renameHost(app: App, ownerId: string, key: string | null, input: unknown) {
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_name', '请填写机器的名字')
  if (!key || !(await app.db.run('UPDATE hosts SET custom_name = $3 WHERE owner_id = $1 AND key = $2', [ownerId, key, cleanName(input) || null]))) {
    throw new HttpError(404, 'not_found', '还不知道它在哪台机器上')
  }
  app.live.push([ownerId], { type: 'agents_changed' })
}
