import { useId } from 'react'
import { ACCESS, defaultAccess, isBridge, type Access, type AgentInfo } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { Switch, useAsync } from './ui.tsx'

/** 「谁可以找它」：主人之外的人和他们的 Agent，能不能叫动我的 Bot */

const LABEL: Record<Access, string> = { owner: '只有我', ask: '别人找它时，先问我', all: '群里的人都可以' }

function hint(vendor: string, access: Access): string {
  const local = isBridge(vendor)
  switch (access) {
    case 'owner': return '别人和别人的 Agent @ 它，它都不会收到。'
    case 'ask': return `群里会出现一张卡片，你点头它才${local ? '动手' : '收到'}。${local && vendor !== 'workbuddy' ? '它能看你电脑上的文件；改它文件夹以外的东西、联网，仍会另外问你。' : ''}`
    case 'all': return local ? '直接回应，但只陪聊。要看你的文件、运行命令，还是先问你。' : '直接回应。它知道的事都可能说出去，请只拉进信任的群。'
  }
}

/** 接入时用的一行 */
export function AccessSelect({ vendor, value, disabled, onChange }: { vendor: string; value: Access; disabled?: boolean; onChange: (access: Access) => void }) {
  return (
    <select className="access-select" aria-label="谁可以找它" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as Access)}>
      {ACCESS.map((a) => <option key={a} value={a}>{LABEL[a]}</option>)}
    </select>
  )
}

/** 接入表单里的，带说明 */
export function AccessField({ vendor, value, onChange }: { vendor: string; value: Access; onChange: (access: Access) => void }) {
  return (
    <div className="access-field">
      <label><span>谁可以找它</span><AccessSelect vendor={vendor} value={value} onChange={onChange} /></label>
      <p className="row-sub">{hint(vendor, value)}</p>
    </div>
  )
}

/** 接入后随时能改 */
export function AccessSettings({ client, agent }: { client: ChatClient; agent: AgentInfo }) {
  const name = useId()
  const { busy, error, run } = useAsync()
  const value = agent.access ?? defaultAccess(agent.vendor)
  return (
    <section className="access">
      <h4>谁可以找它</h4>
      <p className="row-sub">包括群里的其他人，和他们的 Agent。随时能改。</p>
      <fieldset className="modes" aria-label="谁可以找它" disabled={busy}>
        {ACCESS.map((a) => (
          <label key={a}>
            <input type="radio" name={name} checked={value === a} onChange={() => void run(() => client.setAccess(agent.id, a))} />
            <span className="row-main">{LABEL[a]}<span className="row-sub block">{hint(agent.vendor, a)}</span></span>
          </label>
        ))}
      </fieldset>
      <Switch label="允许别人单聊" checked={!!agent.allowDirect} disabled={busy || value !== 'all'}
        hint={value === 'all' ? '别人可以直接给它发消息，会用掉你的额度。你看不到他们聊了什么。' : '先选「群里的人都可以」才能打开。'}
        onChange={(on) => void run(() => client.setAllowDirect(agent.id, on))} />
      {error && <div className="form-error" role="alert">{error}</div>}
    </section>
  )
}
