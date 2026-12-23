import type { Invite } from '@agent-im/protocol'
import { DAY, HttpError, now, type App } from './app.ts'
import { broadcastMember, createConversation, join, memberConversation } from './conversations.ts'
import type { Tx } from './db.ts'

const INVITE_TTL = 7 * DAY
const INVITE_USES = 500

const gone = () => new HttpError(404, 'invite_expired', '邀请链接已失效，请让对方重新发一个')

/** 生成邀请链接。同一个人对同一个会话反复打开邀请窗口，拿到的是同一个链接 */
export async function createInvite(app: App, userId: string, conversationId: string | null): Promise<Invite> {
  if (conversationId) {
    const conv = await memberConversation(app.db, conversationId, userId)
    if (conv.kind !== 'group') throw new HttpError(400, 'direct_full', '私聊不能再加人，请新建群聊')
  }
  const reusable = await app.db.one(
    `SELECT code, expires_at FROM invites WHERE created_by = $1 AND conversation_id IS NOT DISTINCT FROM $2 AND expires_at > $3 AND uses_left > 0
     ORDER BY expires_at DESC LIMIT 1`,
    [userId, conversationId, now() + DAY],
  )
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  const code = reusable?.code ?? Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => alphabet[b % alphabet.length]).join('')
  const expiresAt = reusable?.expires_at ?? now() + INVITE_TTL
  if (!reusable) {
    await app.db.run('INSERT INTO invites (code, conversation_id, created_by, uses_left, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', [
      code, conversationId, userId, INVITE_USES, now(), expiresAt,
    ])
  }
  return { code, url: `${app.config.publicUrl}/i/${code}`, expiresAt }
}

/** 邀请页上显示的内容：谁邀请的、进哪个群 */
export async function readInvite(app: App, code: string): Promise<{ inviter: string; title: string | null }> {
  const r = await app.db.one(
    `SELECT u.display_name, c.title FROM invites i JOIN users u ON u.id = i.created_by LEFT JOIN conversations c ON c.id = i.conversation_id
      WHERE i.code = $1 AND i.expires_at > $2 AND i.uses_left > 0`,
    [code, now()],
  )
  if (!r) throw gone()
  return { inviter: r.display_name, title: r.title }
}

/** 接受邀请，返回进入的会话。已经在里面的人再点一次不占名额 */
export async function acceptInvite(app: App, tx: Tx, code: string, userId: string): Promise<string> {
  const invite = await tx.one('SELECT * FROM invites WHERE code = $1 AND expires_at > $2 AND uses_left > 0 FOR UPDATE', [code, now()])
  if (!invite) throw gone()
  if (!invite.conversation_id) {
    if (invite.created_by === userId) throw new HttpError(400, 'own_invite', '这是你自己的邀请链接，发给别人用吧')
    return (await createConversation(app, tx, userId, { kind: 'direct', members: [{ id: invite.created_by, kind: 'human' }] })).id
  }
  if (await join(app, tx, invite.conversation_id, { id: userId, kind: 'human' }, invite.created_by)) {
    await tx.run('UPDATE invites SET uses_left = uses_left - 1 WHERE code = $1', [code])
    await broadcastMember(app, tx, invite.conversation_id, userId)
  }
  return invite.conversation_id
}
