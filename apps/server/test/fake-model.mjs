/**
 * 假的模型服务（OpenAI 兼容）。按消息里写好的剧本一步步回答，联调网关时不花钱、结果也固定。
 * 剧本写在消息里：<<[{"tool":"terminal","args":{…}},{"say":"好了"}]>>
 *   tool 调用一个工具；say 说话（lines 写成很多行，{i} 是行号）；error 返回 HTTP 错误；wait 先等几毫秒
 */
import { createServer } from 'node:http'

const text = (content) => (typeof content === 'string' ? content : (content ?? []).map((p) => p.text ?? `[${p.type}]`).join('\n'))

export function script(...steps) {
  return `<<${JSON.stringify(steps)}>>`
}

export async function startModel() {
  /** 每次请求看到的全部消息，用来检查模型到底读到了什么 */
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (!req.url.endsWith('/chat/completions')) {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake', object: 'model', context_length: 128000 }] }))
    }
    const body = JSON.parse(raw)
    // 起标题、做摘要之类的旁路请求不带工具，不算对话
    const chat = !!body.tools?.length
    const messages = body.messages.map((m) => ({ ...m, text: text(m.content) }))
    const at = messages.findLastIndex((m) => m.role === 'user' && /<<\[.*\]>>/s.test(m.text))
    // 历史里的旧剧本不算：后面已经有别的用户消息（OpenClaw 会自己附加一段上下文）
    const current = chat && at >= 0 && !messages.slice(at + 1).some((m) => m.role === 'user' && !/^(OpenClaw runtime context|System prompt update)|The Gateway restarted while you were working/.test(m.text))
    const steps = current ? JSON.parse(messages[at].text.match(/<<(\[.*\])>>/s)[1]) : [{ say: '收到' }]
    const done = current ? messages.slice(at + 1).filter((m) => m.role === 'assistant').length : 0
    const step = steps[Math.min(done, steps.length - 1)]
    if (chat) requests.push({ messages, tools: (body.tools ?? []).map((t) => t.function?.name), step })
    if (step.wait) await new Promise((r) => setTimeout(r, step.wait))
    if (res.destroyed) return
    if (step.error) {
      res.writeHead(step.error, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: '假模型故意报错', type: 'invalid_request_error' } }))
    }
    const message = step.tool
      ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } }] }
      : { role: 'assistant', content: step.lines ? Array.from({ length: step.lines }, (_, i) => step.say.replaceAll('{i}', i * 7919)).join('\n') : step.say }
    const finish_reason = step.tool ? 'tool_calls' : 'stop'
    const base = { id: `r${requests.length}`, created: 1, model: 'fake' }
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    if (!body.stream) {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason }], usage }))
    }
    res.setHeader('Content-Type', 'text/event-stream')
    const send = (choices, more = {}) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...more })}\n\n`)
    send([{ index: 0, delta: message, finish_reason: null }])
    send([{ index: 0, delta: {}, finish_reason }])
    send([], { usage })
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => server.close() }
}
