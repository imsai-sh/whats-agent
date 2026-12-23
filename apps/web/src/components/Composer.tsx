import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ConversationSummary, Member } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { convTitle, deafTo, useClientState } from '../lib/view.ts'
import { Avatar, BotTag } from './Avatar.tsx'
import { Icon, Popover, type Point } from './ui.tsx'

const EMOJIS = [...'😀😄😂🤣😊😉😍😘😜🤔😎🥳😅😭😢😡😱😴🙄😏🤝👍👎👌✌👏🙏💪👀👋❤💔🔥🎉✨🎁☕🍻🌹🌞🌙⚡✅❌❓❗💡🚀']

const touch = () => matchMedia('(hover: none)').matches

export function Composer({ client, conv, draft, onDraft, onSent, mentionRef }: {
  client: ChatClient
  conv: ConversationSummary
  draft: string
  /** 离开会话时把没发出去的文字交还，切回来接着写 */
  onDraft: (text: string) => void
  onSent: () => void
  /** 给名片上的「@ TA」用 */
  mentionRef: RefObject<((m: Member) => void) | null>
}) {
  const { agents } = useClientState(client)
  const [text, setText] = useState(draft)
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [mention, setMention] = useState<{ start: number; q: string } | null>(null)
  const [sel, setSel] = useState(0)
  const [emoji, setEmoji] = useState<Point | null>(null)
  const [dragging, setDragging] = useState(false)
  const ta = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const latest = useRef({ text, onDraft })
  latest.current = { text, onDraft }

  useEffect(() => {
    // 手机上不自动聚焦，免得一进会话就弹键盘
    if (!touch()) ta.current?.focus()
    return () => latest.current.onDraft(latest.current.text)
  }, [])

  const candidates = useMemo(() => {
    if (!mention) return []
    const q = mention.q.toLowerCase()
    return conv.members.filter((m) => m.id !== client.me.id && m.name.toLowerCase().includes(q)).slice(0, 8)
  }, [mention, conv.members, client.me.id])

  useEffect(() => {
    const el = ta.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 200) + 'px'
  }, [text])

  function detect(v: string) {
    const caret = ta.current?.selectionStart ?? v.length
    const m = v.slice(0, caret).match(/(^|\s)@([^\s@]*)$/)
    setMention(m ? { start: caret - m[2]!.length - 1, q: m[2]! } : null)
    setSel(0)
  }

  /** 在光标处插入，返回后光标停在插入内容末尾 */
  function insert(s: string, from = ta.current?.selectionStart ?? text.length) {
    const to = ta.current?.selectionEnd ?? text.length
    const next = text.slice(0, from) + s + text.slice(to)
    setText(next)
    requestAnimationFrame(() => {
      ta.current?.focus()
      ta.current?.setSelectionRange(from + s.length, from + s.length)
      detect(next)
    })
  }

  const pad = (from: number) => (from && !/\s/.test(text[from - 1]!) ? ' ' : '')
  const caret = () => ta.current?.selectionStart ?? text.length
  mentionRef.current = (m) => insert(`${pad(caret())}@${m.name} `)

  async function send() {
    const t = text.trim()
    if ((!t && files.length === 0) || busy) return
    const sending = files
    setBusy(true)
    setError('')
    // 先清空输入框，发送期间可以继续打字；失败时如果输入框还空着就把原文放回去
    setText('')
    setFiles([])
    setMention(null)
    ta.current?.focus()
    try {
      await client.send(conv.id, t, sending)
      onSent()
    } catch (e: any) {
      setError(e?.message ?? '发送失败')
      setText((cur) => (cur ? cur : t))
      setFiles((cur) => (cur.length ? cur : sending))
    } finally {
      setBusy(false)
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return
    if (mention && candidates.length) {
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
      if (step) {
        e.preventDefault()
        return setSel((sel + step + candidates.length) % candidates.length)
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        return insert(`@${candidates[sel]!.name} `, mention.start)
      }
      if (e.key === 'Escape') return setMention(null)
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void send()
    }
  }

  const meeting = conv.kind === 'meeting'
  const bots = conv.kind !== 'direct' ? conv.members.filter((m) => m.kind === 'agent') : []
  const deaf = deafTo(conv, client.me.id)
  const reach = meeting ? '会上的 Agent 都会收到'
    : bots.length && deaf.length === bots.length ? '群里的 Agent 都只听自己主人的'
    : conv.notifyMode === 'mention' ? '@ 谁，谁就收到；接着说不用再 @'
    : deaf.length ? `${deaf.map((m) => m.name).join('、')} 只听主人的，其他 Bot 都会收到`
    : '不用 @，群里的 Bot 都会收到'
  // 会议里的 Agent 只收得到文字
  const add = (list: FileList) => meeting ? setError('会议里暂时只能发文字') : setFiles((cur) => [...cur, ...Array.from(list)])

  return (
    <div
      className={dragging ? 'composer dragging' : 'composer'}
      onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        add(e.dataTransfer.files)
      }}
    >
      {mention && candidates.length > 0 && (
        <div className="mention-pop" role="listbox" aria-label="选择要 @ 的成员">
          {candidates.map((m, i) => (
            <button key={m.id} role="option" aria-selected={i === sel} className={i === sel ? 'on' : ''}
              onMouseDown={(e) => { e.preventDefault(); insert(`@${m.name} `, mention.start) }}>
              <Avatar name={m.name} id={m.id} kind={m.kind} avatar={m.avatar} vendor={m.vendor} size={26} />
              <span className="row-main">{m.name}</span>
              {m.kind === 'agent' && <BotTag name={m.name} vendor={m.vendor} machine={agents.find((a) => a.id === m.id)?.machine} />}
            </button>
          ))}
        </div>
      )}
      {error && <div className="composer-error" role="alert">{error}</div>}
      <div className="composer-box">
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => {
          add(e.target.files!)
          e.target.value = ''
          ta.current?.focus()
        }} />
        {files.length > 0 && (
          <div className="chips">
            {files.map((f, i) => (
              <span key={i} className="chip">
                <Icon name="file" size={14} />{f.name}
                <button aria-label={`移除 ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}><Icon name="close" size={12} /></button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={ta}
          rows={1}
          value={text}
          aria-label="消息内容"
          placeholder={`发消息给 ${convTitle(conv, client.me.id)}`}
          onChange={(e) => { setText(e.target.value); detect(e.target.value) }}
          onBlur={() => setMention(null)}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            if (!e.clipboardData.files.length) return
            e.preventDefault()
            add(e.clipboardData.files)
          }}
        />
        <div className="composer-tools">
          <button className="icon-btn" title="表情" aria-label="表情" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setEmoji({ x: r.left, y: r.top }) }}>
            <Icon name="smile" size={19} />
          </button>
          {!meeting && (
            <button className="icon-btn" title="图片或文件" aria-label="发送图片或文件" onClick={() => fileInput.current?.click()}>
              <Icon name="file" size={19} />
            </button>
          )}
          {conv.kind !== 'direct' && (
            <button className="icon-btn" title="@ 成员" aria-label="@ 成员" onClick={() => insert(`${pad(caret())}@`)}>
              <Icon name="at" size={19} />
            </button>
          )}
        </div>
        {bots.length > 0 && <span className="composer-note">{reach}</span>}
        <button className="send" title="发送（Enter），换行用 Shift + Enter" aria-label="发送" disabled={busy || (!text.trim() && !files.length)} onClick={() => void send()}><Icon name="send" size={18} /></button>
      </div>
      {dragging && <div className="drop-hint">松开即可添加文件</div>}
      {emoji && (
        <Popover at={emoji} label="选择表情" className="emoji" onClose={() => setEmoji(null)}>
          {EMOJIS.map((e) => <button key={e} onClick={() => { insert(e); setEmoji(null) }}>{e}</button>)}
        </Popover>
      )}
    </div>
  )
}
