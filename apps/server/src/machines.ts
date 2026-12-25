import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isBridge, isGateway, randomId, VENDORS, type LocalAgent, type MachineInfo, type MachineJob, type MachineReport, type MachineResult } from '@agent-im/protocol'
import { cleanName } from './accounts.ts'
import { createPairing, placePairing, shortCode } from './agents.ts'
import { HttpError, MINUTE, now, type App } from './app.ts'
import { closeCards } from './cards.ts'
import { isOnline, json } from './db.ts'
import { hostName, readHost, renameHost, saveHost } from './hosts.ts'
import { sha256 } from './hash.ts'

/**
 * 主人的云服务器。上面的常驻程序（packages/bridge 的命令行）一直来同步：报上现状，领走要做的事，做完报结果。
 * 要做的事只放在内存里：主人正等着结果，服务重启就让他再点一次。
 */

const CODE_TTL = 30 * MINUTE
const POLL_SECONDS = 25
/** 多久没来领，就当它没连上 */
const PICKUP_LIMIT = 40_000
/** 领走后最多等多久。装 OpenClaw、Hermes 的插件再重启 Gateway 要几分钟 */
const WORK_LIMIT = 6 * MINUTE

interface MachineRow {
  id: string
  owner_id: string
  /** 见 hosts.ts */
  host: string
  name: string
  report: MachineReport
  last_poll_at: number
}

interface Pending {
  job: MachineJob
  taken: () => void
  finish: (result: MachineResult) => void
}

const SELECT = `SELECT m.*, ${hostName('m')} AS name FROM machines m`

const key = (id: string) => `machine:${id}`
const queues = new WeakMap<App, Map<string, Pending[]>>()

function queueOf(app: App, id: string): Pending[] {
  const all = queues.get(app) ?? new Map<string, Pending[]>()
  queues.set(app, all)
  const mine = all.get(id) ?? []
  all.set(id, mine)
  return mine
}

const changed = (app: App, ownerId: string) => app.live.push([ownerId], { type: 'agents_changed' })

// ---------------- 主人的操作 ----------------

/** 在服务器上运行的那一行命令 */
export async function machineCommand(app: App, ownerId: string): Promise<{ command: string; expiresAt: number }> {
  const code = shortCode()
  const expiresAt = now() + CODE_TTL
  await app.db.run('INSERT INTO machine_codes (code_hash, owner_id, expires_at) VALUES ($1, $2, $3)', [sha256(code), ownerId, expiresAt])
  return { command: `curl -fsSL ${app.config.publicUrl}/install.sh | sh -s -- ${code}`, expiresAt }
}

export async function listMachines(app: App, ownerId: string): Promise<MachineInfo[]> {
  const rows = await app.db.query<MachineRow & Record<string, unknown>>(`${SELECT} WHERE owner_id = $1 ORDER BY created_at`, [ownerId])
  return rows.map((m) => ({ ...m.report, id: m.id, name: m.name, online: connected(app, m) }))
}

/** 正在做事时不会来领下一件，也算在线 */
const connected = (app: App, m: MachineRow) => isOnline(app.live.waiting(key(m.id)) || queueOf(app, m.id).length > 0, m.last_poll_at)

async function ownMachine(app: App, ownerId: string, id: string): Promise<MachineRow> {
  const m = await app.db.one<MachineRow & Record<string, unknown>>(`${SELECT} WHERE id = $1 AND owner_id = $2`, [id, ownerId])
  if (!m) throw new HttpError(404, 'not_found', '找不到这台服务器')
  return m
}

export async function renameMachine(app: App, ownerId: string, id: string, input: unknown) {
  await renameHost(app, ownerId, (await ownMachine(app, ownerId, id)).host, input)
}

/** 移除服务器：它和从它接进来的 Bot 的令牌都作废。Bot 的身份和聊天记录留着 */
export async function removeMachine(app: App, ownerId: string, id: string) {
  await ownMachine(app, ownerId, id)
  await app.db.tx(async (tx) => {
    for (const a of await tx.query<{ id: string }>('UPDATE agents SET token_hash = NULL WHERE machine_id = $1 AND revoked_at IS NULL RETURNING id', [id])) await closeCards(app, tx, a.id)
    await tx.run('DELETE FROM machines WHERE id = $1', [id])
    tx.after(() => {
      for (const p of queueOf(app, id).splice(0)) p.finish({ error: '这台服务器已经移除了' })
      app.live.fire(key(id))
      changed(app, ownerId)
    })
  })
}

/** 开关服务器上的一个 Agent。第一次打开时先接进来。等到那边做完才返回 */
export async function operate(app: App, ownerId: string, id: string, input: Record<string, unknown>): Promise<MachineResult> {
  const m = await ownMachine(app, ownerId, id)
  if (!connected(app, m)) throw new HttpError(409, 'offline', `「${m.name}」现在不在线`)
  if (input.agentId !== undefined) {
    const { agentId, enabled } = input
    if (!m.report.bots.some((b) => b.agentId === agentId) || typeof enabled !== 'boolean') throw new HttpError(400, 'bad_request', '参数不正确')
    return dispatch(app, id, { id: randomId('j_', 12), do: 'enable', agentId: agentId as string, enabled })
  }
  const agent = m.report.found.find((a) => a.vendor === input.vendor && a.id === input.agent)
  if (!agent) throw new HttpError(404, 'not_found', '这台服务器上找不到它了')
  const { code, prompt } = await createPairing(app, ownerId, agent.vendor, agent.name)
  if (agent.vendor === 'orca') {
    // 它自己连过来，那边没有要做的
    await placePairing(app.db, code, m.host, agent.id)
    return { code, prompt, note: `还差一步：在 Orca 里打开「${agent.name}」的 Home Chat，把接入提示词发给它。` }
  }
  await app.db.run('UPDATE pairings SET machine_id = $2 WHERE code = $1', [code, id])
  return dispatch(app, id, { id: randomId('j_', 12), do: 'connect', vendor: agent.vendor, agent: agent.id, code })
}

function dispatch(app: App, id: string, job: MachineJob): Promise<MachineResult> {
  const queue = queueOf(app, id)
  return new Promise((resolve) => {
    const finish = (result: MachineResult) => {
      clearTimeout(timer)
      const i = queue.indexOf(pending)
      if (i >= 0) queue.splice(i, 1)
      resolve(result)
    }
    let timer = setTimeout(() => finish({ error: '服务器没有回应，请确认它连着网，再试一次' }), PICKUP_LIMIT)
    let taken = false
    const pending: Pending = {
      job,
      finish,
      taken: () => {
        if (taken) return
        taken = true
        clearTimeout(timer)
        timer = setTimeout(() => finish({ error: '等了很久还没做完，请到服务器上看看' }), WORK_LIMIT)
      },
    }
    queue.push(pending)
    app.live.fire(key(id))
  })
}

// ---------------- 服务器上的程序调用 ----------------

/** 用安装命令里的一次性码换令牌 */
export async function joinMachine(app: App, input: Record<string, unknown>): Promise<{ token: string; name: string }> {
  const token = randomId('mc_', 32)
  const host = readHost(input.device, input.name) ?? { key: 'Linux', name: 'Linux' }
  await app.db.tx(async (tx) => {
    const code = await tx.one<{ owner_id: string }>('DELETE FROM machine_codes WHERE code_hash = $1 AND expires_at > $2 RETURNING owner_id', [
      sha256(String(input.code ?? '').trim().toUpperCase()), now(),
    ])
    if (!code) throw new HttpError(400, 'invalid_code', '安装命令已失效，请在 WhatsAgent 里重新复制一条')
    await saveHost(tx, code.owner_id, host, true)
    await tx.run('INSERT INTO machines (id, owner_id, host, token_hash, report, last_poll_at, created_at) VALUES ($1, $2, $3, $4, $5, 0, $6)', [
      randomId('mc_', 12), code.owner_id, host.key, sha256(token), json({ found: [], bots: [] }), now(),
    ])
    tx.after(() => changed(app, code.owner_id))
  })
  return { token, name: host.name }
}

export async function machineFromToken(app: App, header: string | undefined): Promise<MachineRow> {
  const token = header?.replace(/^Bearer /, '') ?? ''
  const m = token && (await app.db.one<MachineRow & Record<string, unknown>>(`${SELECT} WHERE token_hash = $1`, [sha256(token)]))
  if (!m) throw new HttpError(401, 'unauthorized', '这台服务器已经从 WhatsAgent 里移除')
  return m
}

/** 报上现状，顺便交上件事的结果，然后等着领下一件。version 和自己的不一样，说明程序该更新了 */
export async function syncMachine(app: App, m: MachineRow, input: Record<string, any>, signal: AbortSignal): Promise<{ job?: MachineJob; version?: string }> {
  const queue = queueOf(app, m.id)
  await noteHost(app, m, input)
  const listener = app.live.listen(key(m.id))
  try {
    const report = json(readReport(input))
    // jsonb 不保留键的顺序，交给数据库比
    const { was, moved } = (await app.db.one<{ was: number; moved: boolean }>(
      `UPDATE machines m SET last_poll_at = $2, report = $3 FROM (SELECT id, last_poll_at, report FROM machines WHERE id = $1 FOR UPDATE) old
        WHERE m.id = old.id RETURNING old.last_poll_at AS was, old.report <> m.report AS moved`,
      [m.id, now(), report],
    )) ?? { was: now(), moved: false }
    if (moved || !isOnline(false, was)) changed(app, m.owner_id)
    // 先存好现状再放行，主人那边一刷新就是新的
    const { id, ...result } = input.done ?? {}
    queue.find((p) => p.job.id === id)?.finish(readResult(result))

    if (!queue.length) await listener.wait(POLL_SECONDS * 1000, signal)
    await app.db.run('UPDATE machines SET last_poll_at = $2 WHERE id = $1', [m.id, now()])
    // 没走到那边也不要紧：报结果之前，每次来都会再给一遍
    const next = signal.aborted ? undefined : queue[0]
    next?.taken()
    const version = await bridgeVersion(app)
    return { ...(next ? { job: next.job } : {}), ...(version ? { version } : {}) }
  } finally {
    listener.close()
  }
}

/** 名字以机器上的程序报的为准。换了标识（改过主机名）还是这台，主人起的名字带过去 */
async function noteHost(app: App, m: MachineRow, input: Record<string, unknown>) {
  const host = readHost(input.device, input.name)
  if (!host) return
  const moved = host.key !== m.host
  const renamed = await app.db.tx(async (tx) => {
    const saved = await saveHost(tx, m.owner_id, host, true)
    if (moved) {
      await tx.run(
        `UPDATE hosts h SET custom_name = old.custom_name FROM hosts old
          WHERE h.owner_id = $1 AND h.key = $2 AND h.custom_name IS NULL AND old.owner_id = $1 AND old.key = $3`,
        [m.owner_id, host.key, m.host],
      )
      await tx.run('UPDATE machines SET host = $2 WHERE id = $1', [m.id, host.key])
      await tx.run('UPDATE agents SET host = $2 WHERE machine_id = $1', [m.id, host.key])
    }
    return saved
  })
  if (moved || renamed) changed(app, m.owner_id)
}

const readResult = (r: Record<string, unknown>): MachineResult => ({
  ...(typeof r.error === 'string' ? { error: r.error.slice(0, 500) || '没有成功' } : {}),
  ...(typeof r.agentId === 'string' ? { agentId: r.agentId } : {}),
  ...(typeof r.note === 'string' ? { note: r.note.slice(0, 1000) } : {}),
})

/** 只留下认识的字段，长度也限住 */
function readReport(input: Record<string, unknown>): MachineReport {
  const list = (v: unknown): Record<string, any>[] => (Array.isArray(v) ? v.slice(0, 50).filter((x) => x && typeof x === 'object') : [])
  return {
    found: list(input.found)
      .filter((a) => isGateway(a.vendor) || a.vendor === 'orca')
      .map((a) => ({
        vendor: a.vendor as LocalAgent['vendor'],
        id: String(a.id ?? '').slice(0, 100),
        name: cleanName(a.name) || VENDORS[a.vendor as LocalAgent['vendor']].label,
        ...(a.agentId ? { agentId: String(a.agentId).slice(0, 40) } : {}),
        ...(a.elsewhere ? { elsewhere: String(a.elsewhere).slice(0, 100) } : {}),
      })),
    bots: list(input.bots).flatMap((b) =>
      isBridge(b.vendor)
        ? [{
            agentId: String(b.agentId).slice(0, 40),
            name: cleanName(b.name),
            vendor: b.vendor,
            enabled: b.enabled === true,
            online: b.online === true,
            working: Number(b.working) || 0,
            ...(b.error ? { error: String(b.error).slice(0, 200) } : {}),
          }]
        : [],
    ),
  }
}

// ---------------- 安装 ----------------

/** 打包好的常驻程序。没构建过就没有 */
export const bridgeProgram = (app: App) => readFile(app.config.bridgeFile).catch(() => undefined)

const versions = new Map<string, string>()

/** 用内容的哈希当版本号，部署新版后服务器上的程序会自己跟上 */
async function bridgeVersion(app: App): Promise<string | undefined> {
  const file = await stat(app.config.bridgeFile).catch(() => undefined)
  if (!file) return
  const key = `${app.config.bridgeFile}:${file.mtimeMs}:${file.size}`
  if (!versions.has(key)) {
    const data = await bridgeProgram(app)
    if (!data) return
    versions.clear()
    versions.set(key, createHash('sha256').update(data).digest('hex'))
  }
  return versions.get(key)
}
