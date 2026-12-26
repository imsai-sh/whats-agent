import { readdir, readFile } from 'node:fs/promises'
import { defaultAccess, VENDORS, type Access, type AgentInfo, type ConversationKind, type Member, type NotifyMode, type WakeVia, canCall, type Waker } from '@agent-im/protocol'
import pg from 'pg'
import { now } from './app.ts'

// bigint 列只放毫秒时间戳和自增 ID，都在安全整数范围内，直接当数字用
pg.types.setTypeParser(pg.types.builtins.INT8, Number)

type Row = Record<string, any>

export interface Sql {
  query<T extends Row = Row>(text: string, params?: unknown[]): Promise<T[]>
  one<T extends Row = Row>(text: string, params?: unknown[]): Promise<T | undefined>
  /** 返回影响的行数 */
  run(text: string, params?: unknown[]): Promise<number>
}

/** jsonb 参数。直接传数组会被 pg 当成 PostgreSQL 数组 */
export const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v))

export interface Tx extends Sql {
  /** 提交成功后再做的事：推送、叫醒等待者。回滚就不做 */
  after(fn: () => void): void
}

function wrap(client: { query(text: string, params?: unknown[]): Promise<pg.QueryResult> }): Sql {
  return {
    query: async (text, params) => (await client.query(text, params)).rows,
    one: async (text, params) => (await client.query(text, params)).rows[0],
    run: async (text, params) => (await client.query(text, params)).rowCount ?? 0,
  }
}

export class Db implements Sql {
  private pool: pg.Pool
  query: Sql['query']
  one: Sql['one']
  run: Sql['run']

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 20 })
    // 空闲连接断开（比如数据库重启）不该让进程退出，下次查询会重新建立连接
    this.pool.on('error', (e) => console.error('数据库连接断开', e.message))
    const sql = wrap(this.pool)
    this.query = sql.query
    this.one = sql.one
    this.run = sql.run
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    const after: (() => void)[] = []
    let failed: Error | undefined
    try {
      await client.query('BEGIN')
      const result = await fn({ ...wrap(client), after: (f) => void after.push(f) })
      await client.query('COMMIT')
      for (const f of after) f()
      return result
    } catch (e) {
      failed = e as Error
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      // 连接本身坏了就丢弃，业务错误回滚后可以继续用
      client.release(failed && 'code' in failed && String(failed.code).startsWith('08') ? failed : undefined)
    }
  }

  close() {
    return this.pool.end()
  }
}

/** 按文件名顺序执行还没执行过的迁移。多个进程同时启动时只有一个会执行。 */
export async function migrate(db: Db) {
  const dir = new URL('../migrations/', import.meta.url)
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  await db.tx(async (tx) => {
    await tx.run("SELECT pg_advisory_xact_lock(hashtext('agent-im:migrate'))")
    await tx.run('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at bigint NOT NULL)')
    const done = new Set((await tx.query('SELECT name FROM migrations')).map((r) => r.name))
    for (const name of files.filter((f) => !done.has(f))) {
      await tx.run(await readFile(new URL(name, dir), 'utf8'))
      await tx.run('INSERT INTO migrations VALUES ($1, $2)', [name, now()])
      console.log(`已执行数据库迁移 ${name}`)
    }
  })
}

// ---------------- 各处都要用的行和查询 ----------------

export interface UserRow {
  id: string
  username: string
  display_name: string
  email: string | null
  apple_id: string | null
  google_id: string | null
  /** 正在用的头像编号 */
  avatar: string | null
  created_at: number
}

export interface WakeConfig {
  webhookUrl?: string
  /** 唤醒请求带的 Authorization 头（如 `Bearer xxx`），给需要认证的 Webhook 入口用 */
  webhookAuthorization?: string
  email?: string
  /** 邮箱验证通过的时间；没验证过的邮箱不发唤醒邮件 */
  emailVerifiedAt?: number
}

export interface AgentRow {
  id: string
  owner_id: string
  vendor: string
  name: string
  token_hash: string | null
  wake_config: WakeConfig | null
  wake_secret: string
  created_at: number
  activated_at: number | null
  revoked_at: number | null
  last_poll_at: number
  waking_until: number
  access: Access | null
  /** 它在哪台机器上，见 hosts.ts */
  host: string | null
  machine_id: string | null
  /** 在那台机器上是哪个 Bot，只有 Orca 的有 */
  local_id: string | null
  fallback: boolean
  wake_prompt: string | null
}

export interface ConversationRow {
  id: string
  kind: ConversationKind
  title: string
  /** 私聊双方的 ID。为了找别人的 Bot 开的群，是找的人和那个 Bot */
  direct_key: string | null
  notify_mode: NotifyMode
  created_by: string
  created_at: number
  last_seq: number
  last_at: number
  bot_rounds: number
  /** 以下三项只有会议才有 */
  meeting_code: string | null
  expires_at: number | null
  ended_at: number | null
}

/** 比 Member 多出来的字段只在服务端用，不返回给客户端 */
export interface MemberRow extends Member {
  conversationId: string
  /** 人读到了哪一条；临时参会的 Agent 取走到哪一条 */
  readSeq: number
  lastPollAt: number
  /** 它离线时先走哪条线路。叫不醒的没有 */
  wakeVia?: WakeVia
}

export const getUser = (sql: Sql, id: string) => sql.one<UserRow>('SELECT * FROM users WHERE id = $1', [id])

export const getAgent = (sql: Sql, id: string) => sql.one<AgentRow>('SELECT * FROM agents WHERE id = $1 AND revoked_at IS NULL', [id])

export const getConversation = (sql: Sql, id: string) => sql.one<ConversationRow>('SELECT * FROM conversations WHERE id = $1', [id])

export async function isMember(sql: Sql, conversationId: string, memberId: string): Promise<boolean> {
  return !!(await sql.one('SELECT 1 FROM members WHERE conversation_id = $1 AND member_id = $2', [conversationId, memberId]))
}

/** 会话成员（含名称、主人、厂商），按加入顺序 */
export async function getMembers(sql: Sql, ...conversationIds: string[]): Promise<MemberRow[]> {
  const rows = await sql.query(
    `SELECT m.conversation_id, m.member_id, m.member_kind, m.read_seq, COALESCE(u.display_name, a.name, s.name) AS name, u.avatar,
            a.owner_id, ou.display_name AS owner_name, a.vendor, a.access, a.wake_config, dc.via, a.fallback, COALESCE(a.last_poll_at, s.last_poll_at) AS last_poll_at, s.id AS seat_id
       FROM members m
       LEFT JOIN users u ON m.member_kind = 'human' AND u.id = m.member_id
       LEFT JOIN agents a ON m.member_kind = 'agent' AND a.id = m.member_id
       LEFT JOIN users ou ON ou.id = a.owner_id
       LEFT JOIN desktop_channels dc ON dc.user_id = a.owner_id
       LEFT JOIN seats s ON m.member_kind = 'agent' AND s.id = m.member_id
      WHERE m.conversation_id = ANY($1)
      ORDER BY m.joined_at, m.member_id`,
    [conversationIds],
  )
  return rows.map((r) => {
    const own = wakeReady(r.vendor, r.wake_config) ? (wakeKind(r.vendor) as WakeVia) : undefined
    // 先 Webhook，再守护 Agent，最后邮件
    const via = own !== 'webhook' && hasFallback(r as AgentRow, r.via) ? 'desktop' : own
    return {
    conversationId: r.conversation_id,
    readSeq: r.read_seq,
    lastPollAt: r.last_poll_at ?? 0,
    id: r.member_id,
    kind: r.member_kind,
    name: r.name ?? '(已删除)',
    ...(r.avatar ? { avatar: r.avatar } : {}),
    ...(r.owner_id
      ? { ownerId: r.owner_id, ownerName: r.owner_name ?? undefined, vendor: r.vendor, wakeReady: !!via, ...(via ? { wakeVia: via } : {}), access: r.access ?? defaultAccess(r.vendor) }
      : {}),
    ...(r.seat_id ? { seat: true } : {}),
    }
  })
}

export const humansOf = (members: Member[]) => members.filter((m) => m.kind === 'human').map((m) => m.id)

export function agentInfo(a: AgentRow, ownerName?: string): AgentInfo {
  return {
    id: a.id,
    name: a.name,
    vendor: a.vendor,
    ownerId: a.owner_id,
    ...(ownerName ? { ownerName } : {}),
    access: a.access ?? defaultAccess(a.vendor),
    wakeConfigured: !!a.wake_config,
    ...(wakeUnverified(a) ? { wakeUnverified: true } : {}),
    ...(a.activated_at ? {} : { setupPending: true }),
    createdAt: a.created_at,
  }
}

export const wakeKind = (vendor?: string) => (VENDORS as Record<string, { wake: string }>)[vendor ?? 'custom']?.wake ?? 'webhook'

/** 上报了唤醒邮箱但还没验证（验证前不发唤醒邮件） */
export const wakeUnverified = (a: AgentRow) => !!a.wake_config?.email && !a.wake_config.emailVerifiedAt

/** 主人的守护 Agent 管不管它。via：主人选了谁 */
export const hasFallback = (agent: Pick<AgentRow, 'vendor' | 'fallback'>, via?: Waker | null) => !!via && agent.fallback && canCall(via, agent.vendor)

/** 它自己的唤醒入口能不能用：已上报唤醒地址（邮箱要已验证）。不包括守护 Agent */
export function wakeReady(vendor: string | undefined, cfg: WakeConfig | null): boolean {
  const kind = wakeKind(vendor)
  if (kind === 'none' || !cfg) return false
  return kind === 'email' ? !!cfg.email && !!cfg.emailVerifiedAt : !!cfg.webhookUrl
}

const ONLINE_GRACE = 90_000

/** 正在收消息，或刚收过：只用于界面显示，不影响要不要唤醒 */
export function isOnline(waiting: boolean, lastPollAt: number) {
  return waiting || now() - lastPollAt < ONLINE_GRACE
}
