import { DAY, HOUR, MINUTE, now, type App } from './app.ts'
import { deleteExpiredMeetings } from './meetings.ts'

/** 定时清理过期数据，并在 Agent 掉线后告诉客户端 */
export function startHousekeeping(app: App) {
  const run = (job: (app: App) => Promise<unknown>) => () => void job(app).catch((e) => console.error('定时任务出错', e))
  const timers = [setInterval(run(clean), HOUR), setInterval(run(announceOffline), OFFLINE_CHECK)]
  run(clean)()
  return () => timers.forEach(clearInterval)
}

export async function clean(app: App) {
  const { db } = app
  const t = now()
  await db.run('DELETE FROM sessions WHERE expires_at < $1', [t])
  await db.run('DELETE FROM login_codes WHERE created_at < $1', [t - DAY])
  await db.run('DELETE FROM browser_logins WHERE expires_at < $1', [t])
  await db.run('DELETE FROM pairings WHERE used_at IS NULL AND expires_at < $1', [t - DAY])
  await db.run('DELETE FROM machine_codes WHERE expires_at < $1', [t])
  await db.run('DELETE FROM invites WHERE expires_at < $1', [t])
  await db.run('DELETE FROM oauth_grants WHERE expires_at < $1', [t])
  await db.run('DELETE FROM oauth_clients c WHERE created_at < $1 AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.id)', [t - 90 * DAY])
  await db.run('DELETE FROM email_verifications WHERE expires_at < $1', [t - 7 * DAY])
  await db.run('DELETE FROM wake_log WHERE created_at < $1', [t - 30 * DAY])
  await deleteExpiredMeetings(app)
  // 24 小时内没完成首次唤醒配置的 Agent 作废：令牌失效，主人要重新生成接入码
  await db.run(
    `UPDATE agents SET revoked_at = $1, token_hash = NULL WHERE activated_at IS NULL AND revoked_at IS NULL AND created_at < $2
       AND NOT EXISTS (SELECT 1 FROM members WHERE member_id = agents.id)`,
    [t, t - DAY],
  )
}

const OFFLINE_CHECK = MINUTE / 2
const OFFLINE_AFTER = 1.5 * MINUTE

/** 上线由收消息的请求触发；掉线没有任何请求，只能定时看 */
async function announceOffline(app: App) {
  const t = now()
  const gone = await app.db.query<{ id: string; humans: string[] }>(
    `SELECT a.id, array_agg(DISTINCT h.member_id) AS humans
       FROM (SELECT id, last_poll_at FROM agents UNION ALL SELECT id, last_poll_at FROM seats) a
       JOIN members m ON m.member_id = a.id JOIN members h ON h.conversation_id = m.conversation_id AND h.member_kind = 'human'
      WHERE a.last_poll_at BETWEEN $1 AND $2 GROUP BY a.id`,
    [t - OFFLINE_AFTER - 2 * OFFLINE_CHECK, t - OFFLINE_AFTER],
  )
  for (const a of gone) app.live.push(a.humans, { type: 'presence', agentId: a.id, online: false })
  const machines = await app.db.query<{ owner_id: string }>('SELECT DISTINCT owner_id FROM machines WHERE last_poll_at BETWEEN $1 AND $2', [t - OFFLINE_AFTER - 2 * OFFLINE_CHECK, t - OFFLINE_AFTER])
  app.live.push(machines.map((m) => m.owner_id), { type: 'agents_changed' })
}
