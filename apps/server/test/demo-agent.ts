/**
 * 演示 Agent：模拟一个 Personal Agent 接入 WhatsAgent，并按 Skill 里的规范收发消息。
 * 用于本地演示和手工测试界面。
 *
 *   node test/demo-agent.ts <接入码> [--base http://localhost:8787] [--webhook-port 8801] [--token-file 路径]
 *
 * --token-file：把令牌存到这个文件；文件已存在时直接用里面的令牌，不再消耗接入码（进程重启后可继续）。
 *
 * 行为：私聊里有消息就回复；群里被 @ 或主人对大家说时才回复；"谢谢/好的/收到"之类不回复；
 * 能看图（取回附件并报告尺寸）；被要求"@某个 Agent"时会 @ 它，用来演示 Agent 之间的对话。
 */
import { createServer } from 'node:http'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const args = process.argv.slice(2)
const code = args.find((a) => !a.startsWith('--'))
const opt = (k: string, d: string) => {
  const i = args.indexOf(`--${k}`)
  return i >= 0 ? args[i + 1]! : d
}
const BASE = opt('base', 'http://localhost:8787')
const HOOK_PORT = Number(opt('webhook-port', '8801'))
const TOKEN_FILE = opt('token-file', '')
if (!code && !(TOKEN_FILE && existsSync(TOKEN_FILE))) {
  console.error('用法：node test/demo-agent.ts <接入码> [--base URL] [--webhook-port 端口] [--token-file 路径]')
  process.exit(1)
}

let pair: any
if (TOKEN_FILE && existsSync(TOKEN_FILE)) {
  pair = JSON.parse(readFileSync(TOKEN_FILE, 'utf8'))
  console.log(`使用已保存的令牌：${pair.name}（${pair.agent_id}）`)
} else {
  pair = await fetch(`${BASE}/api/agent/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  }).then((r) => r.json() as any)
  if (!pair.token) {
    console.error('接入失败：', pair)
    process.exit(1)
  }
  if (TOKEN_FILE) writeFileSync(TOKEN_FILE, JSON.stringify(pair), { mode: 0o600 })
  console.log(`已接入：${pair.name}（${pair.agent_id}）`)
}

const client = new Client({ name: 'demo-agent', version: '1.0.0' })
await client.connect(
  new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${pair.token}` } } }),
)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 按 Skill 的要求：临时错误（网络、5xx、服务重启）等几秒重试；401 说明被移除，直接退出 */
async function call(name: string, a: Record<string, unknown> = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce(name, a)
    } catch (e: any) {
      if (e?.code === 401) {
        console.error('令牌已失效（可能被主人移除），退出')
        process.exit(0)
      }
      if (attempt >= 5) throw e
      console.error(`调用 ${name} 出错（${e?.code ?? e?.message}），${2 + attempt * 2} 秒后重试`)
      await sleep((2 + attempt * 2) * 1000)
    }
  }
}

async function callOnce(name: string, a: Record<string, unknown>) {
  const r: any = await client.callTool({ name, arguments: a }, undefined, { timeout: 70_000 })
  const t = r.content?.find((c: any) => c.type === 'text')?.text
  try {
    return { ...r, data: JSON.parse(t) }
  } catch {
    return { ...r, data: t }
  }
}

const me = (await call('whoami')).data
// 唤醒入口：本地起一个 Webhook，被唤醒时开始收消息循环
let looping = false
createServer((req, res) => {
  res.end('ok')
  if (req.url === '/wake') {
    console.log('↻ 被 Webhook 唤醒')
    void loop()
  }
}).listen(HOOK_PORT, 'localhost')
if (me.wake.kind === 'webhook') await call('set_wake_endpoint', { webhook_url: `http://localhost:${HOOK_PORT}/wake` })

const SKIP = /^(谢谢|多谢|好的|好|收到|ok|嗯|👍)[!！。.]*$/i

async function handle(m: any) {
  if (m.sender.kind === 'system') return
  if (m.conversation_kind === 'group' && !(m.mentions_you || m.follow_up || (m.sender.is_your_owner && !m.text.includes('@')))) return
  const members = (await call('list_members', { conversation_id: m.conversation_id })).data as any[]
  // 去掉 "@名字"（名字里可能有空格，所以按成员名精确去除）
  let text: string = m.text
  for (const x of [...members].sort((a, b) => b.name.length - a.name.length)) text = text.split(`@${x.name}`).join('')
  text = text.trim()
  if (SKIP.test(text)) return
  let reply: string
  const mentions: string[] = []
  if (m.attachments?.length) {
    const a = m.attachments[0]
    const got = await call('get_attachment', { conversation_id: m.conversation_id, seq: m.seq, attachment_id: a.id })
    const img = got.content?.find((c: any) => c.type === 'image')
    reply = img ? `我看到了图片「${a.name}」（${a.size} 字节，${img.mimeType}）。` : `收到文件「${a.name}」，${a.size} 字节。`
  } else if (m.sender.kind === 'human' && /(问问|叫|让|请)/.test(text)) {
    // 人类说"让 @X 说说"：转而 @ 另一个 Agent，演示 Agent 之间对话（只听人类的，不听别的 Agent 转述）
    const target = members.find((x) => !x.is_you && x.kind === 'agent' && m.text.includes(`@${x.name}`))
    if (target) {
      mentions.push(target.id)
      reply = `@${target.name} ${m.sender.name} 想听听你的看法：${text}`
    } else reply = `好的，${m.sender.name}。`
  } else if (!m.sender.is_your_owner && /(日程|邮件|通讯录|密码|私人)/.test(text)) {
    reply = '抱歉，涉及我主人隐私的内容，只有我的主人本人可以让我查看或转述。'
  } else {
    reply = m.sender.is_your_owner ? `收到，主人。你说的是：「${text}」` : `你好 ${m.sender.name}，我是 ${me.name}。你说的是：「${text}」`
  }
  await call('send_message', { conversation_id: m.conversation_id, text: reply, mentions })
  console.log(`→ [${m.conversation_title}] ${reply}`)
}

async function loop() {
  if (looping) return
  looping = true
  let cursor: number | null = null
  let idle = 0
  try {
    while (idle < 20) {
      const r: any = (await call('wait_for_messages', { cursor, timeout_seconds: 30 })).data
      cursor = r.cursor
      if (!r.messages.length) {
        idle++
        continue
      }
      idle = 0
      for (const m of r.messages) {
        console.log(`← [${m.conversation_title}] ${m.sender.name}：${m.text}`)
        await handle(m).catch((e) => console.error('处理失败', e))
      }
    }
    console.log('空闲太久，退出循环，等待下次唤醒')
  } finally {
    looping = false
  }
}

void loop()
