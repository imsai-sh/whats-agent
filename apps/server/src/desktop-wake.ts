import { canCall, DESKTOP_APPS, randomId, WAKE_PROMPT_MAX, WAKERS, wokenByDesktop, type DesktopChannel, type Waker } from '@agent-im/protocol'
import { HttpError, MINUTE, now, type App } from './app.ts'
import { getAgent, hasFallback, wakeKind, wakeReady, type AgentRow, type Tx } from './db.ts'
import { sha256 } from './hash.ts'
import { addStep, inboxKey, PENDING } from './inbox.ts'
import { scheduleWake, WAKE_KEY, wakeLog } from './wake.ts'

/**
 * 守护 Agent：有消息要给 Bot、它却没挂着收消息时，让主人电脑上的一个本机 Agent 去看它，停下了就提醒它回来收。
 * 平时不运行，它来取走消息就结束。有 Webhook 的先用 Webhook，叫不来才轮到这里；电脑没开着，或守护没成功时，才发邮件。
 * 可选，默认全关：每个账号一条通道，主人选好由谁来守护，再逐个打开要守护的 Agent。
 * 桌面版说"发出去了"不算数，它真的来取消息才算成功。任务里不含消息内容。
 */

/** 它取走消息后这么久没动静，就去看看是不是停了。真在忙的话，守护 Agent 看得出来，不会打扰 */
const WORK_LIMIT = MINUTE
/** 桌面版一次只叫一个，排队最多等多久 */
const QUEUE_LIMIT = 15 * MINUTE
/** 从桌面版领走到那句话发出去，最多等多久 */
const SEND_LIMIT = 4 * MINUTE
/** 提醒了它，或看到它在忙之后，等多久还没来取就再看一次 */
const ANSWER_LIMIT = 2 * MINUTE
const MAX_TRIES = 3
const POLL_SECONDS = 25
/** 两次领取之间的间隙，不算离线 */
const DESKTOP_GRACE = 15_000

const channelKey = (userId: string) => `desktop:${userId}`

interface ChannelRow {
  user_id: string
  via: Waker
  host: string
  last_poll_at: number
}

interface WakeRow {
  agent_id: string
  id: string
  asked_at: number
  claimed_at: number | null
  sent_at: number | null
  tries: number
}

/** 这种方式能叫哪几家 */
const covered = (via: Waker) => Object.keys(DESKTOP_APPS).filter((v) => canCall(via, v))

export const getChannel = (app: App, userId: string) => app.db.one<ChannelRow>('SELECT user_id, via, host, last_poll_at FROM desktop_channels WHERE user_id = $1', [userId])

/** 正挂着领任务，或正在电脑上操作（这时不会来领） */
async function isAwake(app: App, c: ChannelRow): Promise<boolean> {
  if (app.live.waiting(channelKey(c.user_id)) || now() - c.last_poll_at < DESKTOP_GRACE) return true
  return !!(await app.db.one('SELECT 1 FROM desktop_wakes w JOIN agents a ON a.id = w.agent_id WHERE a.owner_id = $1 AND w.claimed_at > $2 AND w.sent_at IS NULL LIMIT 1', [
    c.user_id, now() - SEND_LIMIT,
  ]))
}

// ---------------- 主人的设置 ----------------

export async function setChannel(app: App, userId: string, via: unknown, host: string): Promise<{ token: string }> {
  if (typeof via !== 'string' || !Object.hasOwn(WAKERS, via)) throw new HttpError(400, 'bad_request', '请选择由谁来守护')
  const token = randomId('wk_', 32)
  await app.db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO desktop_channels (user_id, token_hash, via, host) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET token_hash = excluded.token_hash, via = excluded.via, host = excluded.host, last_poll_at = 0`,
      [userId, sha256(token), via, host.slice(0, 20) || '电脑'],
    )
    await restart(app, tx, userId)
  })
  return { token }
}

/** 通道变了：正在叫的作废，排着的马上按新的设置重新看一遍 */
async function restart(app: App, tx: Tx, userId: string) {
  await tx.run('DELETE FROM desktop_wakes WHERE agent_id IN (SELECT id FROM agents WHERE owner_id = $1)', [userId])
  await tx.run('UPDATE wake_jobs SET run_at = least(run_at, $2) WHERE agent_id IN (SELECT id FROM agents WHERE owner_id = $1 AND vendor = ANY($3))', [
    userId, now(), Object.keys(DESKTOP_APPS),
  ])
  tx.after(() => {
    app.live.fire(WAKE_KEY)
    app.live.push([userId], { type: 'agents_changed' })
  })
}

export async function setFallback(app: App, agent: AgentRow, on: boolean) {
  await app.db.tx(async (tx) => {
    await tx.run('UPDATE agents SET fallback = $2 WHERE id = $1', [agent.id, on])
    if (!on) await tx.run('DELETE FROM desktop_wakes WHERE agent_id = $1', [agent.id])
    tx.after(() => app.live.push([agent.owner_id], { type: 'agents_changed' }))
  })
}

/** 去叫它的整段提示词。清空，或和默认的一样，就跟着默认的走 */
export async function setWakePrompt(app: App, agent: AgentRow, value: unknown) {
  if (!wokenByDesktop(agent.vendor)) throw new HttpError(400, 'bad_request', '这个 Bot 用不上守护 Agent')
  const prompt = typeof value === 'string' ? value.trim() : ''
  if (prompt.length > WAKE_PROMPT_MAX) throw new HttpError(400, 'bad_request', `提示词最多 ${WAKE_PROMPT_MAX} 个字`)
  await app.db.run('UPDATE agents SET wake_prompt = $2 WHERE id = $1', [agent.id, prompt && prompt !== DESKTOP_APPS[agent.vendor].prompt ? prompt : null])
  app.live.push([agent.owner_id], { type: 'agents_changed' })
}

export async function clearChannel(app: App, userId: string) {
  await app.db.tx(async (tx) => {
    if (!(await tx.run('DELETE FROM desktop_channels WHERE user_id = $1', [userId]))) return
    await restart(app, tx, userId)
    tx.after(() => app.live.fire(channelKey(userId)))
  })
}

/** 给主人看的 */
export async function channelInfo(app: App, userId: string): Promise<DesktopChannel | undefined> {
  const c = await getChannel(app, userId)
  return c && { via: c.via, host: c.host, online: await isAwake(app, c) }
}

// ---------------- 唤醒循环调用 ----------------

/** 守护 Agent 管它的话，返回电脑在不在线 */
export async function fallbackFor(app: App, agent: AgentRow): Promise<{ awake: boolean } | undefined> {
  const c = await getChannel(app, agent.owner_id)
  return c && hasFallback(agent, c.via) ? { awake: await isAwake(app, c) } : undefined
}

/** 守护 Agent 正在看，还没有结果 */
export const isCalling = async (app: App, agent: AgentRow) => !!(await app.db.one('SELECT 1 FROM desktop_wakes WHERE agent_id = $1 AND asked_at > $2', [agent.id, agent.last_poll_at]))

/** 它取走了消息、还没确认，多半正在回答。返回到什么时候再看 */
export async function stillWorking(app: App, agent: AgentRow): Promise<number | undefined> {
  const until = agent.last_poll_at + WORK_LIMIT
  if (until <= now()) return
  return (await app.db.one(`SELECT 1 FROM deliveries WHERE agent_id = $1 AND ${PENDING} AND delivered_at IS NOT NULL LIMIT 1`, [agent.id])) ? until : undefined
}

/** 派给桌面版，或者看看上次派的怎么样了。返回下次检查的时间 */
export async function askDesktop(app: App, agent: AgentRow, ids: number[]): Promise<number | undefined> {
  const channel = await getChannel(app, agent.owner_id)
  if (!channel) return
  const w = await app.db.one<WakeRow>('SELECT * FROM desktop_wakes WHERE agent_id = $1', [agent.id])
  const t = now()
  // 它后来来取过，说明那一次已经起作用了，这是新的一次
  const current = w && w.asked_at > agent.last_poll_at ? w : undefined
  const deadline =
    current && (current.sent_at ? current.sent_at + ANSWER_LIMIT : current.claimed_at ? current.claimed_at + SEND_LIMIT : current.asked_at + QUEUE_LIMIT)
  if (deadline && deadline > t) return Math.min(deadline, t + SEND_LIMIT)
  const tries = current?.tries ?? 0
  if (tries >= MAX_TRIES) {
    await giveUp(app, agent, ids, current!.sent_at ? `看了 ${MAX_TRIES} 次，它一直没来取消息` : '电脑没能在规定时间内看完')
    return
  }
  if (!(await isAwake(app, channel))) {
    await app.db.tx((tx) => addStep(app, tx, ids, { status: 'no_wake', fallback: 'desktop', desktopOffline: true }))
    await wakeLog(app, agent.id, 'desktop', channel.via, 'desktop_offline')
    // 那台电脑再连上来时会重新排
    await forget(app, agent.id)
    return
  }
  await app.db.run(
    `INSERT INTO desktop_wakes (agent_id, id, asked_at, tries) VALUES ($1, $2, $3, $4)
     ON CONFLICT (agent_id) DO UPDATE SET id = excluded.id, asked_at = excluded.asked_at, tries = excluded.tries, claimed_at = NULL, sent_at = NULL`,
    [agent.id, randomId('w_', 12), t, tries + 1],
  )
  app.live.fire(channelKey(agent.owner_id))
  return t + SEND_LIMIT
}

const forget = (app: App, agentId: string) => app.db.run('DELETE FROM desktop_wakes WHERE agent_id = $1', [agentId])

async function giveUp(app: App, agent: AgentRow, ids: number[], error: string) {
  await app.db.tx(async (tx) => {
    await tx.run('DELETE FROM desktop_wakes WHERE agent_id = $1', [agent.id])
    await addStep(app, tx, ids, { status: 'remind_failed', fallback: 'desktop', error })
    if (wakeKind(agent.vendor) === 'email' && wakeReady(agent.vendor, agent.wake_config)) {
      // 最后再发一封邮件试试
      await scheduleWake(tx, agent.id, now())
      tx.after(() => app.live.fire(WAKE_KEY))
    } else {
      // 这批不再管了，有新消息时再试
      await tx.run('UPDATE deliveries SET woken_at = $2 WHERE id = ANY($1)', [ids, now()])
    }
  })
  await wakeLog(app, agent.id, 'desktop', '-', 'failed', error)
}

const WAITING = `${PENDING} AND delivered_at IS NULL AND woken_at IS NULL`

const waitingIds = async (app: App, agentId: string) =>
  (await app.db.query<{ id: number }>(`SELECT id FROM deliveries WHERE agent_id = $1 AND ${WAITING} ORDER BY id LIMIT 500`, [agentId])).map((r) => r.id)

// ---------------- 桌面版调用 ----------------

async function byToken(app: App, token: string): Promise<ChannelRow> {
  const c = token && (await app.db.one<ChannelRow>('SELECT user_id, via, host, last_poll_at FROM desktop_channels WHERE token_hash = $1', [sha256(token)]))
  if (!c) throw new HttpError(401, 'unauthorized', '已经改由别的电脑去叫，或关闭了')
  return c
}

const touch = (app: App, userId: string) => app.db.run('UPDATE desktop_channels SET last_poll_at = $2 WHERE user_id = $1', [userId, now()])

/** 长轮询：有任务马上返回，每个任务只领得到一次。vendor 告诉它要操作哪个 App，prompt 是主人改过的提示词 */
export async function nextDesktopWake(app: App, token: string, signal: AbortSignal): Promise<{ id?: string; vendor?: string; prompt?: string }> {
  const channel = await byToken(app, token)
  const { user_id: userId } = channel
  const back = !(await isAwake(app, channel))
  const listener = app.live.listen(channelKey(userId))
  try {
    await touch(app, userId)
    // 刚连上来：之前没人去看的、发了邮件还没来的、Webhook 叫过很久还没来的，现在补上
    if (back) {
      const agents = await app.db.query<{ id: string }>(
        `SELECT id FROM agents a WHERE owner_id = $1 AND vendor = ANY($2) AND fallback AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM deliveries WHERE agent_id = a.id AND ${PENDING} AND delivered_at IS NULL AND (woken_at IS NULL OR (steps->-1->>'status' = 'reminded' AND (steps->-1->>'fallback' = 'email' OR woken_at <= $3))))`,
        [userId, covered(channel.via), now() - 5 * MINUTE],
      )
      for (const { id } of agents) await scheduleWake(app.db, id, now())
      if (agents.length) app.live.fire(WAKE_KEY)
    }
    for (const deadline = now() + POLL_SECONDS * 1000; !signal.aborted; ) {
      await byToken(app, token)
      const claimed = await app.db.one<{ id: string; vendor: string; wake_prompt: string | null }>(
        `UPDATE desktop_wakes w SET claimed_at = $2 FROM agents a
          WHERE a.id = w.agent_id AND w.claimed_at IS NULL
            AND w.agent_id = (SELECT w2.agent_id FROM desktop_wakes w2 JOIN agents a2 ON a2.id = w2.agent_id
                               WHERE a2.owner_id = $1 AND w2.claimed_at IS NULL ORDER BY w2.asked_at LIMIT 1)
         RETURNING w.id, a.vendor, a.wake_prompt`,
        [userId, now()],
      )
      if (claimed) return { id: claimed.id, vendor: claimed.vendor, ...(claimed.wake_prompt ? { prompt: claimed.wake_prompt } : {}) }
      if (now() >= deadline || app.live.stopped) break
      await listener.wait(deadline - now(), signal)
    }
    if (!signal.aborted) await touch(app, userId)
    return {}
  } finally {
    listener.close()
  }
}

const findWake = (app: App, userId: string, wakeId: string) =>
  app.db.one<WakeRow>('SELECT w.* FROM desktop_wakes w JOIN agents a ON a.id = w.agent_id WHERE w.id = $1 AND a.owner_id = $2', [wakeId, userId])

/** 按下发送之前再确认一次：它可能已经自己回来了 */
export async function checkDesktopWake(app: App, token: string, wakeId: string): Promise<{ go: boolean }> {
  const { user_id: userId } = await byToken(app, token)
  await touch(app, userId)
  const w = await findWake(app, userId, wakeId)
  const agent = w && (await getAgent(app.db, w.agent_id))
  return { go: !!agent && !app.live.waiting(inboxKey(agent.id)) && agent.last_poll_at < w.asked_at && (await waitingIds(app, agent.id)).length > 0 }
}

/** 看完了：提醒发出去了；它在忙，没打扰；或者没办成 */
export async function finishDesktopWake(app: App, token: string, wakeId: string, result: { busy: boolean; error?: string }) {
  const { user_id: userId } = await byToken(app, token)
  await touch(app, userId)
  const w = await findWake(app, userId, wakeId)
  if (!w) return
  const id = w.agent_id
  const agent = await getAgent(app.db, id)
  if (!agent) return
  const ids = await waitingIds(app, id)
  if (result.error !== undefined) return giveUp(app, agent, ids, result.error.slice(0, 200) || '没能打开它')
  const checkAt = now() + ANSWER_LIMIT
  await app.db.tx(async (tx) => {
    await tx.run('UPDATE desktop_wakes SET sent_at = $2 WHERE id = $1', [wakeId, now()])
    await addStep(app, tx, ids, { fallback: 'desktop', ms: now() - w.asked_at, ...(result.busy ? { status: 'pending', defer: 'busy', checkAt } : { status: 'reminded' }) })
  })
  await wakeLog(app, id, 'desktop', '-', result.busy ? 'skipped_online' : 'sent')
  // 改成按"等它来取"的时限检查
  await app.db.run('UPDATE wake_jobs SET run_at = $2 WHERE agent_id = $1', [id, checkAt])
}
