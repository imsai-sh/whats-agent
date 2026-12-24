/** 给模型用的三个工具：主动发消息、看聊天记录、列会话 */
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { attachment, MAX_FILE } from './client.js'

export const TOOLS = ['agent_im_send', 'agent_im_history', 'agent_im_list']
/** 不是主人说的话，只能用这个 */
export const GUEST_TOOLS = ['agent_im_history']

function tool(name, description, properties, required, run) {
  return {
    name, label: name, description, catalogMode: 'direct-only', parameters: { type: 'object', properties, required },
    async execute(_id, args) {
      const data = await run(args)
      return { content: [{ type: 'text', text: JSON.stringify(data) }], details: data }
    },
  }
}

/** current：正在 WhatsAgent 的哪个会话里，不在就是空 */
export function tools({ im, current, workspace }) {
  const conversation = { type: 'string', description: '会话 ID，从 agent_im_list 里查' }

  async function ownerChat() {
    const c = (await im.call('list_conversations')).find((c) => c.kind === 'direct' && c.members.some((m) => m.is_your_owner))
    if (!c) throw new Error('还没有和主人的私聊，请填 conversation_id')
    return c.conversation_id
  }

  async function load(path) {
    const file = resolve(workspace ?? '.', path.replace(/^~(?=\/)/, homedir()))
    if ((await stat(file)).size > MAX_FILE) throw new Error(`${path} 超过 20MB，发不了`)
    return attachment(await readFile(file), file)
  }

  return [
    tool('agent_im_send', '主动在 WhatsAgent 里发一条消息，比如到别的会话说一声，或在定时任务里通知主人。回复当前会话不要用它，直接写回答。', {
      text: { type: 'string' },
      conversation_id: { ...conversation, description: '发到哪个会话。不填就是当前会话；不在 WhatsAgent 里时是和主人的私聊' },
      mentions: { type: 'array', items: { type: 'string' }, description: '点名的成员名字或 ID' },
      files: { type: 'array', items: { type: 'string' }, description: '要一起发的本机文件路径' },
    }, ['text'], async ({ text, conversation_id, mentions = [], files = [] }) =>
      im.call('send_message', {
        conversation_id: conversation_id || current || (await ownerChat()),
        text, mentions, attachments: await Promise.all(files.map(load)), idempotency_key: randomUUID(),
      })),
    // 在 WhatsAgent 里只能看当前会话：群里的人不能借它看到别处的聊天
    tool('agent_im_history', '查看 WhatsAgent 会话之前的聊天记录。在 WhatsAgent 里只能看当前会话。', {
      conversation_id: conversation, before_seq: { type: 'integer', description: '看这条之前的' }, limit: { type: 'integer' },
    }, [], async ({ conversation_id, before_seq, limit = 20 }) =>
      im.call('get_history', { conversation_id: current || conversation_id || (await ownerChat()), limit: Math.min(limit, 50), ...(before_seq ? { before_seq } : {}) })),
    tool('agent_im_list', '列出你在 WhatsAgent 的所有会话和成员', {}, [], () => im.call('list_conversations')),
  ]
}
