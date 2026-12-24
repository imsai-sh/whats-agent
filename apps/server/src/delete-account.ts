import { revokeAgent } from './agents.ts'
import type { App } from './app.ts'
import { revokeApple } from './apple-login.ts'
import { destroyConversation, removeMember } from './conversations.ts'
import { getMembers, json, type ConversationRow, type UserRow } from './db.ts'
import { sha256 } from './hash.ts'

/**
 * 删除账号，马上生效，不能恢复。私聊和找 Bot 开的群整个删掉；其他群留给其他人，他和他的 Agent 在里面发过的内容抹掉。
 * appleCode：用苹果账号登录的人，App 会重新拿一个授权码，用来撤销苹果那边的授权
 */
export async function deleteAccount(app: App, user: UserRow, appleCode?: string) {
  if (user.apple_id && appleCode) await revokeApple(app, appleCode, user.apple_id)
  const agents = await app.db.query<{ id: string; revoked_at: number | null }>('SELECT id, revoked_at FROM agents WHERE owner_id = $1', [user.id])
  for (const a of agents) if (!a.revoked_at) await revokeAgent(app, user.id, a.id)
  const ids = [user.id, ...agents.map((a) => a.id)]

  await app.db.tx(async (tx) => {
    // 正在登录的、正在接 Agent 的，等这边删完就找不到账号了
    if (!(await tx.one('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id]))) return
    const sessions = await tx.query<{ token_hash: string }>('SELECT token_hash FROM sessions WHERE user_id = $1', [user.id])
    // 按固定顺序，避免和别的操作互相等死
    const convs = await tx.query<ConversationRow & Record<string, unknown>>(
      'SELECT * FROM conversations WHERE created_by = $1 OR id IN (SELECT conversation_id FROM members WHERE member_id = $1) ORDER BY id FOR UPDATE',
      [user.id],
    )
    for (const c of convs) {
      const members = await getMembers(tx, c.id)
      const heir = members.find((m) => m.kind === 'human' && m.id !== user.id)
      if (c.direct_key || !heir) {
        await destroyConversation(app, tx, c.id)
        continue
      }
      // 群交给最早进来的人，否则没人能移人、删群
      if (c.created_by === user.id) await tx.run('UPDATE conversations SET created_by = $2 WHERE id = $1', [c.id, heir.id])
      if (members.some((m) => m.id === user.id)) await removeMember(app, tx, user.id, c.id, user.id)
    }

    await tx.run('UPDATE messages SET body = $2, card = NULL WHERE sender_id = ANY($1) AND system IS NULL', [ids, json({ text: '（这个账号已删除，内容不再显示）' })])
    await tx.run(`UPDATE messages SET system = jsonb_set(system, '{memberName}', '"已删除的账号"') WHERE system->>'memberId' = ANY($1)`, [ids])
    await tx.run(`UPDATE messages SET system = jsonb_set(system, '{ownerName}', '"已删除的账号"') WHERE system->>'memberId' = ANY($1) AND system->>'type' = 'member_requested'`, [ids])
    await tx.run(`UPDATE messages SET system = jsonb_set(system, '{by}', '"已删除的账号"') WHERE conversation_id = ANY($1) AND system->>'by' = $2`, [convs.map((c) => c.id), user.display_name])
    await tx.run('DELETE FROM attachments WHERE uploader = ANY($1)', [ids])
    await tx.run('DELETE FROM join_requests WHERE requested_by = $1', [user.id])
    await tx.run('DELETE FROM wake_log WHERE agent_id = ANY($1)', [ids])
    if (user.email) await tx.run('DELETE FROM login_codes WHERE email_hash = $1', [sha256(user.email)])
    // 登录状态、Agent、推送标识、头像、邀请、拉黑名单跟着一起删
    await tx.run('DELETE FROM users WHERE id = $1', [user.id])
    tx.after(() => sessions.forEach((s) => app.live.closeSession(user.id, s.token_hash)))
  })
}
