import { publicUser } from './accounts.ts'
import { HttpError, now, type App } from './app.ts'
import { memberConversation } from './conversations.ts'
import { getMembers, getUser, type Sql, type UserRow } from './db.ts'
import { getMany } from './messages.ts'

/** 举报、拉黑、不让发的词 */

/** 两个人之间，有一方拉黑了另一方 */
export const isBlocked = async (sql: Sql, a: string, b: string) =>
  !!(await sql.one('SELECT 1 FROM blocks WHERE (user_id = $1 AND blocked_id = $2) OR (user_id = $2 AND blocked_id = $1)', [a, b]))

/** 不说是谁拉黑了谁 */
export async function checkNotBlocked(sql: Sql, a: string, b: string) {
  if (await isBlocked(sql, a, b)) throw new HttpError(403, 'blocked', '你们之间有一方拉黑了对方，不能这样做')
}

export const listBlocks = async (app: App, userId: string) =>
  (await app.db.query<UserRow & Record<string, unknown>>('SELECT u.* FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.user_id = $1 ORDER BY b.created_at DESC', [userId])).map(publicUser)

export async function block(app: App, userId: string, targetId: string) {
  if (targetId === userId) throw new HttpError(400, 'invalid', '不能拉黑自己')
  if (!(await getUser(app.db, targetId))) throw new HttpError(404, 'user_not_found', '找不到这个用户')
  await app.db.run('INSERT INTO blocks (user_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [userId, targetId, now()])
}

export const unblock = (app: App, userId: string, targetId: string) => app.db.run('DELETE FROM blocks WHERE user_id = $1 AND blocked_id = $2', [userId, targetId])

/** 举报一条消息，或会话里的一个成员。存下来，并发邮件给运营的人 */
export async function report(app: App, user: UserRow, input: { conversationId: string; seq?: number; memberId?: string; reason: string }) {
  await memberConversation(app.db, input.conversationId, user.id)
  const message = input.seq === undefined ? undefined : (await getMany(app.db, [{ conversationId: input.conversationId, seq: input.seq }]))[0]
  if (input.seq !== undefined && (!message || message.senderKind === 'system')) throw new HttpError(404, 'not_found', '找不到这条消息')
  const target = message?.senderId ?? input.memberId
  if (!target || (!message && !(await getMembers(app.db, input.conversationId)).some((m) => m.id === target))) throw new HttpError(404, 'not_found', '找不到要举报的成员')
  const reason = input.reason.trim().slice(0, 500) || '未说明'
  const excerpt = (message?.body?.text ?? message?.card?.title ?? '').slice(0, 2000)
  const row = await app.db.one('INSERT INTO reports (reporter_id, target_id, conversation_id, seq, reason, excerpt, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id', [
    user.id, target, input.conversationId, input.seq ?? null, reason, excerpt || null, now(),
  ])
  const { contactEmail } = app.config
  if (!contactEmail) return
  // 内容在数据库里看，不放进邮件
  const text = `收到举报 #${row!.id}（${reason}）。被举报：${target}，会话：${input.conversationId}${input.seq === undefined ? '' : `，第 ${input.seq} 条消息`}。请在 24 小时内处理。`
  app.mail.send({ to: contactEmail, subject: `[WhatsAgent] 举报 #${row!.id}`, text, html: `<p>${text}</p>` }).catch((e) => console.error('举报通知发送失败', (e as Error).name))
}

/** 人发的消息、昵称、群名里有不允许的词就不让发 */
export function checkText(app: App, ...texts: unknown[]) {
  if (!app.config.blockedWords.length) return
  const all = texts.filter((t) => typeof t === 'string').join('\n').toLowerCase()
  if (app.config.blockedWords.some((w) => all.includes(w))) throw new HttpError(400, 'objectionable', '里面有不允许发布的内容，请修改后再试')
}
