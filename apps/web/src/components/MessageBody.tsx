import { useEffect, useState } from 'react'
import type { AttachmentRef, ConversationSummary, Member } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { tokenize, type Token } from '../lib/richText.ts'
import { Icon, useCopy } from './ui.tsx'

export function RichText({ text, members, meId }: { text: string; members: Member[]; meId: string }) {
  const me = members.find((m) => m.id === meId)
  return <div className="text"><Tokens list={tokenize(text, members.map((m) => m.name))} me={me && `@${me.name}`} /></div>
}

function Tokens({ list, me }: { list: Token[]; me?: string }) {
  return list.map((k, i) => {
    switch (k.t) {
      case 'text': return k.v
      case 'code': return <code key={i}>{k.v}</code>
      case 'bold': return <strong key={i}><Tokens list={k.children} me={me} /></strong>
      case 'mention': return <span key={i} className={k.v.toLowerCase() === me?.toLowerCase() ? 'mention me' : 'mention'}>{k.v}</span>
      case 'link': return <a key={i} href={k.href} title={k.href} target="_blank" rel="noopener noreferrer">{k.v}</a>
      case 'pre': return <CodeBlock key={i} code={k.v} lang={k.lang} />
    }
  })
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  return (
    <div className="code-block">
      <div className="code-head"><span>{lang || '代码'}</span><CopyButton text={code} /></div>
      <pre>{code}</pre>
    </div>
  )
}

export function CopyButton({ text }: { text: string }) {
  const { copied, copy } = useCopy()
  return (
    <button className="copy-btn" title="复制" aria-label="复制" onClick={() => void copy(text)}>
      <Icon name={copied ? 'check' : 'copy'} size={15} />
    </button>
  )
}

function fmtSize(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function Attachment({ a, conv, client }: { a: AttachmentRef; conv: ConversationSummary; client: ChatClient }) {
  const isImage = a.mime.startsWith('image/') && a.size < 15 * 1024 * 1024
  const [url, setUrl] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const [zoom, setZoom] = useState(false)

  useEffect(() => {
    if (!isImage) return
    client.attachmentUrl(conv.id, a).then(setUrl, (e) => setErr(e?.message ?? '加载失败'))
  }, [isImage, a, client, conv.id])

  async function download() {
    try {
      const link = document.createElement('a')
      link.href = await client.attachmentUrl(conv.id, a)
      link.download = a.name
      link.click()
    } catch (e: any) {
      setErr(e?.message ?? '下载失败')
    }
  }

  if (isImage) {
    return (
      <>
        {url
          ? <button className="att-image" aria-label={`查看图片 ${a.name}`} onClick={() => setZoom(true)}><img src={url} alt={a.name} /></button>
          : <div className="att-ph">{err || '图片加载中…'}</div>}
        {zoom && url && <Lightbox url={url} name={a.name} onDownload={download} onClose={() => setZoom(false)} />}
      </>
    )
  }
  return (
    <button className="att-file" title="点击下载" onClick={download}>
      <span className="att-meta">
        <span className="att-name">{a.name}</span>
        <span className="att-size">{err || fmtSize(a.size)}</span>
      </span>
      <span className="att-icon">{a.name.includes('.') ? a.name.split('.').pop()!.slice(0, 4) : <Icon name="file" />}</span>
    </button>
  )
}

function Lightbox({ url, name, onDownload, onClose }: { url: string; name: string; onDownload: () => void; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={name} onClick={onClose}>
      <img src={url} alt={name} onClick={(e) => e.stopPropagation()} />
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <button aria-label="保存图片" title="保存图片" onClick={onDownload}><Icon name="download" /></button>
        <button aria-label="关闭" title="关闭" autoFocus onClick={onClose}><Icon name="close" /></button>
      </div>
    </div>
  )
}
