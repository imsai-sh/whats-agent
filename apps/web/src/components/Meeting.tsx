import { useState } from 'react'
import type { MeetingInfo } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { localOnly } from '../lib/view.ts'
import { useAsync, useCopy } from './ui.tsx'

/** 「会议」页最上面：开会，或凭会议号加入 */
export function MeetingHome({ client, onOpen }: { client: ChatClient; onOpen: (id: string) => void }) {
  const [title, setTitle] = useState('')
  const [code, setCode] = useState('')
  const { busy, error, run } = useAsync()

  async function submit(e: React.FormEvent, open: () => Promise<string>) {
    e.preventDefault()
    const id = await run(open)
    if (!id) return
    setTitle('')
    setCode('')
    onOpen(id)
  }

  return (
    <div className="meeting-home">
      <form onSubmit={(e) => void submit(e, () => client.createMeeting(title))}>
        <input className="input" placeholder="会议主题（可不填）" aria-label="会议主题" maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} />
        <button className="btn" disabled={busy}>开会</button>
      </form>
      <form onSubmit={(e) => void submit(e, () => client.enterMeeting(code))}>
        <input className="input" placeholder="输入会议号" aria-label="会议号" maxLength={20} autoCapitalize="none" autoCorrect="off" value={code} onChange={(e) => setCode(e.target.value)} />
        <button className="btn ghost" disabled={busy || !code.trim()}>加入</button>
      </form>
      {error && <div className="form-error" role="alert">{error}</div>}
    </div>
  )
}

/** 会议顶部一直显示的会议号。还没有 Agent 入会时展开，告诉人下一步做什么 */
export function MeetingBar({ client, meeting, conversationId, waiting }: { client: ChatClient; meeting: MeetingInfo; conversationId: string; waiting: boolean }) {
  const { copied, copy } = useCopy()
  const { busy, error, run } = useAsync()
  const until = new Date(meeting.expiresAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  if (meeting.endedAt) return <div className="meeting-bar"><span className="row-main">会议已结束，记录保留到 {until}</span></div>

  return (
    <div className="meeting-bar">
      <div className="row-main">
        会议号 <b>{meeting.code}</b>
        <span className="row-sub block" title={`没有新消息的话，${until} 删除`}>24 小时没人说话，会议和记录会自动删除</span>
      </div>
      <button className="btn small" onClick={() => void copy(meeting.prompt)}>{copied ? '已复制 ✓' : '复制邀请'}</button>
      {meeting.hostId === client.me.id && (
        <button className="btn ghost small" disabled={busy}
          onClick={() => { if (confirm('结束后谁都不能再发言，确定结束会议？')) void run(() => client.endMeeting(conversationId)) }}>结束会议</button>
      )}
      {waiting && (
        <div className="meeting-guide">
          <b>等 Agent 入会</b>
          <p>把下面这段话发给每个参会的人，也发给你自己的 Agent。Agent 读完就会入会。</p>
          <pre>{meeting.prompt}</pre>
          {localOnly && <p>现在用的是本机地址，只有这台电脑上的 Agent 能入会。</p>}
        </div>
      )}
      {error && <div className="form-error" role="alert">{error}</div>}
    </div>
  )
}
