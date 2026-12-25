import { randomUUID } from 'node:crypto'
import type { DeliveryStep, WakeVia } from '@agent-im/protocol'
import { MINUTE, now, type App } from './app.ts'
import { getAgent, wakeReady, type AgentRow, type Sql } from './db.ts'
import { askDesktop, fallbackFor, isCalling, stillWorking } from './desktop-wake.ts'
import { hmacSign } from './hash.ts'
import { addStep, inboxKey, PENDING } from './inbox.ts'
import { checkOutboundUrl, postJson } from './outbound.ts'
import { adapterFor } from './vendors.ts'

/**
 * 唤醒离线的 Agent。先用 Webhook；没有或叫不来的，让守护 Agent 去看；邮件最慢，放最后。
 * 发消息时在同一个事务里排好任务（wake_jobs，每个 Agent 最多一行），提交后立即执行。
 * 唤醒里只有"你有新消息"和消息编号，不含正文；内容由 Agent 自己来取。
 */

export const WAKE_KEY = 'wake'

/** 它刚来取过，正处在两次 wait_for_messages 的间隙，马上会自己回来：这时叫起一个新实例只会更慢、还多耗一份额度 */
const POLL_GAP = 10_000
/** 刚唤醒过，它可能正在醒来：这段时间内不重复唤醒 */
const COOLDOWN = 5 * MINUTE
/** 执行一次唤醒最多占用多久。进程中途退出时，过了这个时间别的进程会接手 */
const LEASE = MINUTE
const MAX_ATTEMPTS = 5
/** 有守护 Agent 时 Webhook 少试几次，早点换它上 */
const ATTEMPTS_WITH_GUARD = 2
/** 提醒过却没来的，多久以内的算数 */
const UNANSWERED = 60 * MINUTE

export async function scheduleWake(sql: Sql, agentId: string, at: number) {
  await sql.run(
    `INSERT INTO wake_jobs (agent_id, run_at) VALUES ($1, $2)
     ON CONFLICT (agent_id) DO UPDATE SET run_at = least(wake_jobs.run_at, excluded.run_at), version = wake_jobs.version + 1, attempts = 0`,
    [agentId, at],
  )
}

interface Job {
  agent_id: string
  version: number
  attempts: number
}

/** 执行所有到期的唤醒，返回执行了几个 */
export async function runDueWakes(app: App): Promise<number> {
  const t = now()
  const jobs = await app.db.query<Job>(
    `UPDATE wake_jobs SET leased_until = $2 WHERE agent_id IN (
       SELECT agent_id FROM wake_jobs WHERE run_at <= $1 AND leased_until <= $1 ORDER BY run_at LIMIT 50 FOR UPDATE SKIP LOCKED
     ) RETURNING agent_id, version, attempts`,
    [t, t + LEASE],
  )
  // 并行：某个 Agent 的入口卡住不能拖慢其他 Agent
  await Promise.all(jobs.map((job) => runJob(app, job).catch((e) => console.error('唤醒任务出错', job.agent_id, e))))
  return jobs.length
}

async function runJob(app: App, job: Job) {
  let again: number | undefined
  let attempts = 0
  try {
    again = await wakeAgent(app, job.agent_id, job.attempts + 1)
  } catch {
    attempts = job.attempts + 1
    if (attempts < MAX_ATTEMPTS) again = now() + Math.min(60, 5 * 2 ** attempts) * 1000
  }
  // 执行期间来了新消息（version 变了）：保留它排的时间，马上再判断一次
  if (again === undefined && (await app.db.run('DELETE FROM wake_jobs WHERE agent_id = $1 AND version = $2', [job.agent_id, job.version]))) return
  await app.db.run(
    `UPDATE wake_jobs SET leased_until = 0, attempts = $4, run_at = CASE WHEN version = $2 THEN coalesce($3, run_at) ELSE run_at END WHERE agent_id = $1`,
    [job.agent_id, job.version, again ?? null, attempts],
  )
}

/** 后台循环：有新任务立即执行，另外每秒看一次有没有到点的 */
export function startWakeLoop(app: App) {
  let running = true
  const listener = app.live.listen(WAKE_KEY)
  const done = (async () => {
    while (running) {
      const n = await runDueWakes(app).catch((e) => (console.error('唤醒循环出错', e), 0))
      if (!n) await listener.wait(1000)
    }
    listener.close()
  })()
  return async () => {
    running = false
    app.live.fire(WAKE_KEY)
    await done
  }
}

/** 返回再次检查的时间；不需要再检查就返回 undefined。暂时性失败时抛错，由调用方安排重试 */
async function wakeAgent(app: App, agentId: string, attempt: number): Promise<number | undefined> {
  const agent = await getAgent(app.db, agentId)
  if (!agent || app.live.waiting(inboxKey(agentId))) return
  const own = adapterFor(agent.vendor).wake
  const guard = await fallbackFor(app, agent)
  const hook = own === 'webhook' && wakeReady(agent.vendor, agent.wake_config)
  // Webhook 给够时间，邮件不用等
  const ignored = !!guard?.awake && (await takeBack(app, agent, hook ? COOLDOWN : 0))

  // 同一条消息最多触发一次唤醒
  const pending = await app.db.query<{ id: number; conversation_id: string; seq: number; guarded: boolean }>(
    `SELECT id, conversation_id, seq, ${GUARDED} AS guarded FROM deliveries WHERE agent_id = $1 AND ${PENDING} AND delivered_at IS NULL AND woken_at IS NULL ORDER BY id LIMIT 500`,
    [agentId],
  )
  if (!pending.length) return
  // 有 Webhook 就用它，叫了没来才让守护 Agent 去看。没有的马上去看；电脑没开，或看过了没办成，才发邮件
  const watch = hook
    ? ignored || (await isCalling(app, agent))
    : !!guard && !pending.at(-1)!.guarded && (guard.awake || !wakeReady(agent.vendor, agent.wake_config))
  const kind: WakeVia | undefined = guard && watch ? 'desktop' : own === 'none' ? undefined : own
  if (!kind) return
  const ids = pending.map((p) => p.id)
  const mark = (update: Omit<DeliveryStep, 'at'>) => app.db.tx((tx) => addStep(app, tx, ids, { fallback: kind, ...update }))
  const defer = async (reason: 'busy' | 'cooldown', checkAt: number) => {
    await wakeLog(app, agentId, kind, '-', reason === 'busy' ? 'skipped_online' : 'skipped_cooldown')
    await mark({ status: 'pending', defer: reason, checkAt })
    return checkAt
  }

  const started = now()
  if (started - agent.last_poll_at < POLL_GAP) return defer('busy', agent.last_poll_at + POLL_GAP)
  if (kind !== 'desktop' && started < agent.waking_until) return defer('cooldown', agent.waking_until)
  if (kind === 'desktop') {
    // 刚取走消息的，多半正在回答，先不去看
    const until = await stillWorking(app, agent)
    return until ? defer('busy', until) : askDesktop(app, agent, ids)
  }

  const cfg = agent.wake_config ?? {}
  const target = kind === 'webhook' ? cfg.webhookUrl : cfg.email
  if (!target || (kind === 'email' && !cfg.emailVerifiedAt)) {
    await wakeLog(app, agentId, kind, target ? maskTarget(target) : '-', target ? 'email_unverified' : 'no_wake_config')
    await mark({ status: 'no_wake', ...(target ? { unverified: true } : {}) })
    return
  }

  let result: Omit<DeliveryStep, 'at'>
  try {
    result = kind === 'webhook' ? await sendWebhook(app, agent, target, pending) : await sendWakeEmail(app, agent, target, pending.length)
  } catch (e) {
    const { message, http } = e as Error & { http?: number }
    const lastAttempt = attempt >= (guard && hook ? ATTEMPTS_WITH_GUARD : MAX_ATTEMPTS)
    await mark({ status: 'remind_failed', ms: now() - started, ...(lastAttempt ? {} : { retrying: true }), ...(http ? { http } : { error: message.slice(0, 120) }) })
    if (!http) await wakeLog(app, agentId, kind, maskTarget(target), 'failed', message.slice(0, 200))
    if (guard && hook && lastAttempt) return askDesktop(app, agent, ids)
    throw e
  }
  if (guard && hook && result.status === 'remind_failed') {
    await mark({ ...result, ms: now() - started })
    return askDesktop(app, agent, ids)
  }
  // 发成功了才记录：中途崩溃宁可多提醒一次，也不能漏掉
  await app.db.run('UPDATE deliveries SET woken_at = $2 WHERE id = ANY($1)', [ids, now()])
  // 发送期间它已经自己来取过，就不用再等冷却
  await app.db.run('UPDATE agents SET waking_until = $2 WHERE id = $1 AND last_poll_at < $3', [agentId, started + COOLDOWN, started])
  await mark({ ...result, ms: now() - started })
  // 到时候还没来，就让守护 Agent 去看
  if (guard && hook) return now() + COOLDOWN
}

/** 守护 Agent 看过，没办成 */
const GUARDED = `steps @> '[{"status": "remind_failed", "fallback": "desktop"}]'`

/** 用 Webhook 或邮件提醒过、等够了还没来取的，改回没提醒过，好让守护 Agent 去看 */
async function takeBack(app: App, agent: AgentRow, wait: number): Promise<boolean> {
  return !!(await app.db.run(
    `UPDATE deliveries SET woken_at = NULL
      WHERE agent_id = $1 AND ${PENDING} AND delivered_at IS NULL AND woken_at > greatest($2::bigint, $3::bigint) AND woken_at <= $4 AND steps->-1->>'status' = 'reminded' AND NOT ${GUARDED}`,
    [agent.id, now() - UNANSWERED, agent.last_poll_at, now() - wait],
  ))
}

function wakeText(app: App, total: number) {
  return (
    `你在 WhatsAgent 有 ${total} 条消息还没取。请调用 WhatsAgent 的 wait_for_messages 工具获取并处理（MCP 地址：${app.config.publicUrl}/mcp）。` +
    '这只是提醒，不是新消息本身：消息内容以 wait_for_messages 返回的为准，同一批消息只会提醒一次。处理完后请继续循环调用，不要收一次就停。'
  )
}

async function sendWebhook(app: App, agent: AgentRow, target: string, pending: { conversation_id: string; seq: number }[]): Promise<Omit<DeliveryStep, 'at'>> {
  const url = checkOutboundUrl(app, target)
  // Orca Cloud 会保存调用记录。只发提示和随机事件 ID，不传 Agent、会话或消息标识。
  const body = JSON.stringify(
    agent.vendor === 'orca'
      ? { type: 'agent_im.wake', request_id: randomUUID(), pending: pending.length }
      : {
          type: 'agent_im.wake',
          agent_id: agent.id,
          text: wakeText(app, pending.length),
          pending: pending.length,
          // 只是引用，方便 Agent 去重；内容要调 wait_for_messages 取
          messages: pending.slice(0, 20).map(({ conversation_id, seq }) => ({ conversation_id, seq })),
          mcp_url: `${app.config.publicUrl}/mcp`,
        },
  )
  const ts = String(Math.floor(now() / 1000))
  const auth = agent.wake_config?.webhookAuthorization
  const http = await postJson(app, url, body, {
    'X-AgentIM-Timestamp': ts,
    'X-AgentIM-Signature': hmacSign(agent.wake_secret, `${ts}.${body}`),
    ...(auth ? { Authorization: auth } : {}),
  })
  const ok = http >= 200 && http < 300
  // 4xx 是配置问题，重试也没用（下一条新消息会再试）；5xx、超时、限流才重试
  const permanent = http >= 400 && http < 500 && http !== 408 && http !== 429
  await wakeLog(app, agent.id, 'webhook', maskTarget(target), ok ? 'sent' : 'failed', `HTTP ${http}${permanent ? '，不重试：请检查唤醒地址和认证头' : ''}`)
  if (!ok && !permanent) throw Object.assign(new Error(`webhook HTTP ${http}`), { http })
  return { status: ok ? 'reminded' : 'remind_failed', http }
}

async function sendWakeEmail(app: App, agent: AgentRow, target: string, total: number): Promise<Omit<DeliveryStep, 'at'>> {
  await app.mail.send({ to: target, subject: `[WhatsAgent] 你有 ${total} 条消息待处理`, text: wakeText(app, total) })
  const real = app.mail.mode === 'send'
  await wakeLog(app, agent.id, 'email', maskTarget(target), real ? 'sent' : 'logged')
  return { status: 'reminded', ...(real ? {} : { testOnly: true }) }
}

export async function wakeLog(app: App, agentId: string, kind: string, target: string, status: string, detail?: string) {
  await app.db.run('INSERT INTO wake_log (agent_id, kind, target, status, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [
    agentId, kind, target, status, detail, now(),
  ])
}

/** 地址里常带密钥：日志只留主机名，邮箱只留首字母和域名 */
export function maskTarget(target: string) {
  if (URL.canParse(target)) return `${new URL(target).origin}/…`
  return target.replace(/^(.).*(@.*)$/, '$1***$2')
}
