import { randomId } from '@agent-im/protocol'
import { now } from './app.ts'
import type { Sql } from './db.ts'

/**
 * 附件存在 PostgreSQL 里：少一个要部署和备份的东西，删会话时也会一起删掉。
 * 量大了要换成对象存储，只需要改这两个函数。
 */

export const MAX_FILE = 50 * 1024 * 1024

export async function putFile(sql: Sql, conversationId: string, uploader: string, data: Uint8Array): Promise<string> {
  const id = randomId('f_', 12)
  await sql.run('INSERT INTO attachments (id, conversation_id, uploader, data, created_at) VALUES ($1, $2, $3, $4, $5)', [
    id, conversationId, uploader, Buffer.from(data.buffer, data.byteOffset, data.byteLength), now(),
  ])
  return id
}

export async function getFile(sql: Sql, conversationId: string, id: string): Promise<Buffer | undefined> {
  return (await sql.one<{ data: Buffer }>('SELECT data FROM attachments WHERE id = $1 AND conversation_id = $2', [id, conversationId]))?.data
}
