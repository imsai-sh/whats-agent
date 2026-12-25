import { DESKTOP_APPS } from '@agent-im/protocol'
import { expect, it } from 'vitest'
import { until, useServer } from './harness.ts'

const t = useServer()

type Alice = Awaited<ReturnType<typeof t.human>>
const turnOn = (owner: Alice, bot: { id: string }) => owner.post(`/agents/${bot.id}/fallback`, { on: true })

async function setup() {
  const alice = await t.human('Alice')
  const bot = await alice.bot('doubao')
  await turnOn(alice, bot)
  const dm = await alice.directWith(bot.id)
  // 先收掉接入时的那条
  await bot.drain()
  await bot.away()
  const { token } = await alice.post('/desktop-wake', { via: 'claude', host: 'Mac' })
  const pc = (path: string, json: object = {}, signal?: AbortSignal) => t.api(`/desktop-wake/${path}`, { method: 'POST', token, json, ...(signal ? { signal } : {}) })
  const steps = async () => (await alice.messages(dm)).at(-1)!.deliveries![0]!.steps!
  const status = async () => (await steps()).at(-1)!.status
  /** 时限到了 */
  const expire = async (col: 'asked_at' | 'sent_at') => {
    await t.app.db.run(`UPDATE desktop_wakes SET ${col} = ${col} - 600000 WHERE agent_id = $1`, [bot.id])
    await t.app.db.run('UPDATE wake_jobs SET run_at = 0 WHERE agent_id = $1', [bot.id])
  }
  return { alice, bot, dm, token, pc, steps, status, expire }
}

/** 接一个邮箱已经验证过的 Muse */
async function withMuse(alice: Alice) {
  const muse = await alice.bot('muse')
  await turnOn(alice, muse)
  await muse.tool('confirm_wake_email', { code: await until(() => t.sent.findLast((m) => m.to === muse.wakeEmail)?.text.match(/验证码：([A-Z0-9]{8})/)?.[1]) })
  await muse.drain()
  await muse.away()
  const dm = await alice.directWith(muse.id)
  return { muse, dm, last: async () => (await alice.messages(dm)).at(-1)!.deliveries![0]!.steps!.at(-1)! }
}

it('不在线：派给电脑，发出去后等它真的来取；只领得到一次', async () => {
  const { alice, bot, dm, pc, steps, status } = await setup()
  const job = pc('next')
  await alice.send(dm, '在吗')
  const { id } = await job
  expect(id).toMatch(/^w_/)
  expect(await pc('check', { id })).toEqual({ go: true })
  expect(await pc('check', { id: 'w_other' })).toEqual({ go: false })
  await pc('done', { id })
  expect(await status()).toBe('reminded')
  expect((await bot.poll()).messages).toHaveLength(1)
  expect((await steps()).at(-1)).toMatchObject({ status: 'delivered', afterReminder: 'desktop' })
  const mine = await alice.get('/agents')
  expect(mine.desktopWake).toEqual({ via: 'claude', host: 'Mac', online: true })
  expect(mine.agents[0].wakeConfigured).toBe(true)
})

it('它正挂着收消息：直接送到，不去操作它的 App', async () => {
  const { alice, bot, dm, pc } = await setup()
  const abort = new AbortController()
  let got: { id?: string } | undefined
  void pc('next', {}, abort.signal).then((r) => (got = r), () => {})
  const polling = bot.poll(undefined, 10)
  await until(() => t.app.live.waiting(`agent:${bot.id}`))
  await alice.send(dm, '在吗')
  expect((await polling).messages).toHaveLength(1)
  await new Promise((r) => setTimeout(r, 1500))
  expect(got).toBeUndefined()
  abort.abort()
})

it('取走了消息还在处理：先不插话；发送前它自己回来了：不发', async () => {
  const { alice, bot, dm, pc, steps } = await setup()
  await alice.send(dm, '第一件事')
  await bot.poll()
  // 过了轮询间隙，但还没处理完
  await t.app.db.run('UPDATE agents SET last_poll_at = last_poll_at - 30000 WHERE id = $1', [bot.id])
  await alice.send(dm, '第二件事')
  await until(async () => (await steps()).at(-1)!.defer === 'busy')
  expect(await t.app.db.one('SELECT id FROM desktop_wakes WHERE agent_id = $1', [bot.id])).toBeUndefined()
  // 很久没动静，当它停了
  await bot.away()
  await t.app.db.run('UPDATE wake_jobs SET run_at = 0 WHERE agent_id = $1', [bot.id])
  const { id } = await pc('next')
  expect(id).toBeTruthy()
  await bot.poll()
  expect(await pc('check', { id })).toEqual({ go: false })
})

it('提醒了没来：再去看，三次还不来就说明没叫到；有新消息再试', async () => {
  const { alice, dm, pc, steps, status, expire } = await setup()
  const first = pc('next')
  await alice.send(dm, '在吗')
  await pc('done', { id: (await first).id })
  await expire('sent_at')
  const { id } = await pc('next')
  expect(id).toBeTruthy()
  await pc('done', { id })
  await expire('sent_at')
  await pc('done', { id: (await pc('next')).id })
  await expire('sent_at')
  await until(async () => (await status()) === 'remind_failed')
  expect((await steps()).at(-1)!.error).toContain('3 次')
  const next = pc('next')
  await alice.send(dm, '还在吗')
  expect((await next).id).toBeTruthy()
})

it('电脑没开：说清楚，等它连上马上补叫；操作失败时带上原因', async () => {
  const { alice, dm, pc, steps, status } = await setup()
  await alice.send(dm, '在吗')
  await until(async () => (await status()) === 'no_wake')
  expect((await steps()).at(-1)!.desktopOffline).toBe(true)
  const { id } = await pc('next')
  await pc('done', { id, error: '侧栏里没有这个对话' })
  expect((await steps()).at(-1)).toMatchObject({ status: 'remind_failed', error: '侧栏里没有这个对话' })
})

it('打开了的都走它，按先后一个个派；别人的不管，有自己唤醒入口的也不管', async () => {
  const { alice, pc, dm } = await setup()
  const second = await alice.bot('doubao')
  const grok = await alice.bot('grok')
  const eve = await t.human('Eve')
  const hers = await eve.bot('doubao')
  await turnOn(alice, second)
  await turnOn(eve, hers)
  for (const b of [second, grok, hers]) await b.drain(), await b.away()
  const dm2 = await alice.directWith(second.id)
  await alice.send(dm, '一')
  const a = await pc('next')
  expect(a).toMatchObject({ vendor: 'doubao' })
  // 正在操作第一个，不来领任务，也不算离线
  await t.app.db.run('UPDATE desktop_channels SET last_poll_at = 0')
  await alice.send(dm2, '二')
  await alice.send(await alice.directWith(grok.id), '三')
  await eve.send(await eve.directWith(hers.id), '四')
  await until(() => t.app.db.one('SELECT 1 FROM desktop_wakes WHERE agent_id = $1', [second.id]))
  await pc('done', { id: a.id })
  const b = await pc('next')
  expect(b.id).toBeTruthy()
  expect(b.id).not.toBe(a.id)
  expect(await t.app.db.query('SELECT 1 FROM desktop_wakes WHERE agent_id = ANY($1)', [[grok.id, hers.id]])).toEqual([])
})

it('参数不对不收；换电脑或关闭后，旧令牌作废；别人的令牌碰不到我的任务', async () => {
  const { alice, bot, dm, pc, steps } = await setup()
  await expect(alice.post('/desktop-wake', { via: 'rm -rf' })).rejects.toMatchObject({ status: 400 })
  const eve = await t.human('Eve')
  const { token } = await eve.post('/desktop-wake', { via: 'codex', host: 'Mac' })
  const job = pc('next')
  await alice.send(dm, '在吗')
  const { id } = await job
  expect(await t.api('/desktop-wake/check', { method: 'POST', token, json: { id } })).toEqual({ go: false })
  await t.api('/desktop-wake/done', { method: 'POST', token, json: { id, error: '捣乱' } })
  expect(await pc('check', { id })).toEqual({ go: true })
  await alice.post('/desktop-wake', { clear: true })
  await expect(pc('next')).rejects.toMatchObject({ status: 401 })
  await alice.send(dm, '还在吗')
  expect((await steps())[0]).not.toHaveProperty('fallback')
  await until(async () => !(await t.app.db.one('SELECT 1 FROM wake_jobs WHERE agent_id = $1', [bot.id])))
})

it('默认是关的：选好了由谁去叫，也不会去叫没打开的 Bot', async () => {
  const { alice, bot, dm, pc, steps } = await setup()
  const fresh = await alice.bot('doubao')
  const mine = async (id: string) => (await alice.get('/agents')).agents.find((a: { id: string }) => a.id === id)
  expect(await mine(fresh.id)).toMatchObject({ wakeConfigured: false })
  expect(await mine(fresh.id)).not.toHaveProperty('fallback')
  await alice.post(`/agents/${bot.id}/fallback`, { on: false })
  await alice.send(dm, '在吗')
  expect((await steps())[0]).not.toHaveProperty('fallback')
  const eve = await t.human('Eve')
  await expect(turnOn(eve, bot)).rejects.toMatchObject({ status: 404 })
  await turnOn(alice, bot)
  const job = pc('next')
  await alice.send(dm, '还在吗')
  expect((await job).id).toBeTruthy()
})

it('主人能改整段提示词：随任务派给电脑，只有自己看得到；清空或写回默认的就跟着默认走', async () => {
  const { alice, bot, dm, pc } = await setup()
  const write = (prompt: string, who = alice, id = bot.id) => who.post(`/agents/${id}/wake-prompt`, { prompt })
  const mine = async () => (await alice.get('/agents')).agents.find((a: { id: string }) => a.id === bot.id)
  await write('  打开 https://www.doubao.com，找「收消息」  ')
  expect((await mine()).wakePrompt).toBe('打开 https://www.doubao.com，找「收消息」')
  const job = pc('next')
  await alice.send(dm, '在吗')
  expect(await job).toEqual({ id: expect.any(String), vendor: 'doubao', prompt: '打开 https://www.doubao.com，找「收消息」' })
  for (const back of ['', DESKTOP_APPS.doubao.prompt]) {
    await write('别的')
    await write(back)
    expect(await mine()).not.toHaveProperty('wakePrompt')
  }
  await expect(write('字'.repeat(2001))).rejects.toMatchObject({ status: 400 })
  await expect(write('x', await t.human('Eve'))).rejects.toMatchObject({ status: 404 })
  await expect(write('x', alice, (await alice.bot('grok')).id)).rejects.toMatchObject({ status: 400 })
})

it('接入时打开的，接好就生效；叫不了的产品不理会', async () => {
  const { alice } = await setup()
  for (const [vendor, on] of [['duet', true], ['grok', undefined]] as const) {
    const { code } = await alice.post('/pairings', { vendor, name: vendor, fallback: true })
    const { agent_id } = await t.api('/agent/pair', { method: 'POST', json: { code } })
    expect((await alice.get('/agents')).agents.find((a: { id: string }) => a.id === agent_id).fallback).toBe(on)
  }
})

it('用邮件的马上去看，不先发邮件；看过没办成，才发邮件，不来回折腾', async () => {
  const { alice, pc } = await setup()
  const { muse, dm, last } = await withMuse(alice)
  const job = pc('next')
  const before = t.sent.length
  await alice.send(dm, '一')
  const a = await job
  expect(a.vendor).toBe('muse')
  expect((await last()).fallback).toBe('desktop')
  expect(t.sent.length).toBe(before)
  await pc('done', { id: a.id, error: '没有登录' })
  await until(() => t.sent.length > before)
  await until(async () => (await last()).status === 'reminded')
  expect(await last()).toMatchObject({ fallback: 'email' })
  // 邮件发了也没来：同一条不再去看
  await alice.post('/desktop-wake', { via: 'claude', host: 'Mac' }).then(({ token }) => t.api('/desktop-wake/next', { method: 'POST', token, json: {}, signal: AbortSignal.timeout(1500) }).catch(() => {}))
  expect(await t.app.db.one('SELECT 1 FROM desktop_wakes WHERE agent_id = $1', [muse.id])).toBeUndefined()
})

it('电脑没开：先发邮件；电脑一连上，还没来的马上去看', async () => {
  const { alice, pc } = await setup()
  const { dm, last } = await withMuse(alice)
  await t.app.db.run('UPDATE desktop_channels SET last_poll_at = 0')
  await alice.send(dm, '一')
  await until(async () => (await last()).status === 'reminded')
  expect(await last()).toMatchObject({ fallback: 'email' })
  expect((await pc('next')).vendor).toBe('muse')
})

it('看到它在忙：不算提醒过，过一会儿再看；看了三次还没来就算了', async () => {
  const { alice, dm, pc, steps, status, expire } = await setup()
  const first = pc('next')
  await alice.send(dm, '在吗')
  await pc('done', { id: (await first).id, busy: true })
  expect((await steps()).at(-1)).toMatchObject({ status: 'pending', defer: 'busy', fallback: 'desktop' })
  for (let n = 0; n < 2; n++) {
    await expire('sent_at')
    await pc('done', { id: (await pc('next')).id, busy: true })
  }
  await expire('sent_at')
  await until(async () => (await status()) === 'remind_failed')
})

it('有 Webhook 的先用 Webhook，不去看；发不通马上去看，发了 5 分钟没来也去看，看了没办成不再重复', async () => {
  const { alice, pc } = await setup()
  const dots = await alice.bot('dots')
  await turnOn(alice, dots)
  await dots.tool('set_wake_endpoint', { webhook_url: t.hookUrl })
  await dots.drain()
  await dots.away()
  const dm = await alice.directWith(dots.id)
  const last = async () => (await alice.messages(dm)).at(-1)!.deliveries![0]!.steps!.at(-1)!
  const watching = () => t.app.db.one('SELECT 1 FROM desktop_wakes WHERE agent_id = $1', [dots.id])
  const again = () => t.app.db.run('UPDATE wake_jobs SET run_at = 0 WHERE agent_id = $1', [dots.id])
  const job = pc('next')
  await alice.send(dm, '一')
  await until(async () => (await last()).status === 'reminded')
  expect(await last()).toMatchObject({ fallback: 'webhook' })
  expect(await watching()).toBeUndefined()
  await t.app.db.run('UPDATE deliveries SET woken_at = woken_at - 301000 WHERE agent_id = $1', [dots.id])
  await again()
  const sent = t.hooks.length
  const { id, vendor } = await job
  expect(vendor).toBe('dots')
  await again()
  await pc('done', { id, error: '没有登录' })
  expect(await last()).toMatchObject({ status: 'remind_failed', fallback: 'desktop' })
  await new Promise((r) => setTimeout(r, 1200))
  expect(t.hooks.length).toBe(sent)

  t.hookStatus = 404
  try {
    await dots.away()
    const next = pc('next')
    await alice.send(dm, '二')
    expect((await next).vendor).toBe('dots')
  } finally {
    t.hookStatus = 200
  }
})

it('选的方式叫不了的产品不派', async () => {
  const { alice } = await setup()
  const dots = await alice.bot('dots')
  await turnOn(alice, dots)
  const configured = async () => (await alice.get('/agents')).agents.find((a: { id: string }) => a.id === dots.id).wakeConfigured
  expect(await configured()).toBe(true)
  await alice.post('/desktop-wake', { via: 'codex', host: 'Mac' })
  await t.app.db.run('UPDATE agents SET wake_config = NULL WHERE id = $1', [dots.id])
  expect(await configured()).toBe(false)
})
