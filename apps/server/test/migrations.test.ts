import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { useServer } from './harness.ts'

const t = useServer()

describe('数据库迁移', () => {
  it('005 删掉访客和他们的私聊、Bot，正常用户的数据不动，访客建的群交给别人', async () => {
    const { db } = t.app
    const [alice, bob, guest] = [await t.human('Alice'), await t.human('Bob'), await t.human('Guest')]
    const person = (id: string) => ({ id, kind: 'human' as const })
    const kept = await alice.group('留下的群', person(bob.id), person(guest.id))
    await guest.send(kept, '访客说过的话')
    const handed = await guest.group('访客建的群', person(bob.id))
    await guest.group('只有访客的群')
    const direct = async (a: typeof alice, b: typeof alice) =>
      (await a.post('/conversations', { kind: 'direct', members: [person(b.id)] })).conversation.id as string
    const friends = await direct(alice, bob)
    await direct(guest, alice)
    const bot = await guest.bot('custom', { wake: true })

    await db.run('ALTER TABLE users DROP CONSTRAINT users_can_login')
    await db.run('UPDATE users SET email = NULL WHERE id = $1', [guest.id])
    const sql = await readFile(new URL('../migrations/005_no_guests.sql', import.meta.url), 'utf8')
    await db.tx((tx) => tx.run(sql))

    const ids = async (query: string) => (await db.query(query)).map((r) => r.id).sort()
    expect(await ids('SELECT id FROM users')).toEqual([alice.id, bob.id].sort())
    expect(await ids(`SELECT id FROM agents WHERE id = '${bot.id}'`)).toEqual([])
    expect(await ids("SELECT id FROM conversations WHERE kind <> 'meeting'")).toEqual([kept, handed, friends].sort())
    expect((await db.one('SELECT created_by FROM conversations WHERE id = $1', [handed]))!.created_by).toBe(bob.id)
    expect((await alice.messages(kept)).map((m) => m.body?.text)).toContain('访客说过的话')
    expect((await alice.conversations()).find((c) => c.id === kept)!.members.map((m) => m.id).sort()).toEqual([alice.id, bob.id].sort())
    await expect(db.run("INSERT INTO users (id, username, display_name, created_at) VALUES ('x', 'x', 'x', 1)")).rejects.toThrow(/users_can_login/)
  })

  it('015 DSH 改用全名，主人自己起的名字和别家的不动', async () => {
    const { db } = t.app
    const alice = await t.human('Alice')
    const names = ['DSH', 'DSH · Mac mini', 'DSH 2', '我的 DSH', 'DSHell']
    const bots = []
    for (const name of names) bots.push(await alice.bot('dsh', { name }))
    const other = await alice.bot('codex', { name: 'DSH · 测试' })
    const sql = await readFile(new URL('../migrations/015_agent_direct.sql', import.meta.url), 'utf8')
    await db.tx((tx) => tx.run(sql.replace('ADD COLUMN', 'ADD COLUMN IF NOT EXISTS')))
    const name = async (id: string) => (await db.one('SELECT name FROM agents WHERE id = $1', [id]))!.name
    expect(await Promise.all(bots.map((b) => name(b.id)))).toEqual(['DeepSeek Harness', 'DeepSeek Harness · Mac mini', 'DeepSeek Harness 2', '我的 DSH', 'DSHell'])
    expect(await name(other.id)).toBe('DSH · 测试')
  })
})
