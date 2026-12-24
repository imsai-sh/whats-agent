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

  it('016 以前和别人的 Bot 的单聊变成普通群，主人不会被拉进来；和自己 Bot 的不动', async () => {
    const { db } = t.app
    const [alice, bob] = [await t.human('Alice'), await t.human('Bob')]
    const bot = await alice.bot('codex', { name: 'Codex' })
    const own = (await alice.conversations()).find((c) => c.kind === 'direct')!.id
    const old = (await bob.post('/conversations', { kind: 'direct', members: [{ id: alice.id, kind: 'human' }] })).conversation.id
    await db.run("UPDATE members SET member_id = $2, member_kind = 'agent' WHERE conversation_id = $1 AND member_id = $3", [old, bot.id, alice.id])
    await db.run('UPDATE conversations SET direct_key = $2 WHERE id = $1', [old, [bob.id, bot.id].sort().join(':')])
    const sql = await readFile(new URL('../migrations/016_bot_chat_group.sql', import.meta.url), 'utf8')
    await db.tx((tx) => tx.run(sql.replace('DROP COLUMN', 'DROP COLUMN IF EXISTS')))
    expect((await alice.conversations()).find((c) => c.id === own)!.kind).toBe('direct')
    expect((await bob.conversations()).find((c) => c.id === old)!.kind).toBe('group')
    const { conversation } = await bob.post('/conversations', { kind: 'direct', members: [{ id: bot.id, kind: 'agent' }] })
    expect(conversation.id).not.toBe(old)
    expect((await alice.conversations()).some((c) => c.id === old)).toBe(false)
  })

  it('017 机器名搬到 hosts，服务器原来的名字留着', async () => {
    const sql = await readFile(new URL('../migrations/017_hosts.sql', import.meta.url), 'utf8')
    const shown = await t.app.db.tx(async (tx) => {
      await tx.run(`CREATE SCHEMA old; SET LOCAL search_path TO old;
        CREATE TABLE users (id text PRIMARY KEY);
        CREATE TABLE machines (id text PRIMARY KEY, owner_id text, name text);
        CREATE TABLE agents (id text, owner_id text, machine text, machine_id text);
        INSERT INTO users VALUES ('u'), ('v');
        INSERT INTO machines VALUES ('mc', 'u', '杭州');
        INSERT INTO agents VALUES ('1', 'u', '杭州', 'mc'), ('2', 'u', 'Mac', NULL), ('3', 'u', 'Mac', NULL), ('4', 'v', 'Mac', NULL), ('5', 'u', NULL, NULL)`)
      await tx.run(sql)
      const rows = await tx.query('SELECT a.id, coalesce(h.custom_name, h.name) AS name FROM agents a LEFT JOIN hosts h ON h.owner_id = a.owner_id AND h.key = a.host ORDER BY a.id')
      await tx.run('DROP SCHEMA old CASCADE')
      return rows.map((r) => r.name)
    })
    expect(shown).toEqual(['杭州', 'Mac', 'Mac', 'Mac', null])
  })
})
