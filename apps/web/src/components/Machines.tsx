import { useEffect, useState } from 'react'
import { isBridge, type MachineInfo } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { connectLocal, machineAgents, type FoundAgent } from '../lib/desktop.ts'
import { localOnly, useClientState } from '../lib/view.ts'
import { Avatar } from './Avatar.tsx'
import { AgentRows, localHint, LocalAccess, LocalSwitch, OrcaPrompt } from './Connect.tsx'
import { Modal, useAsync, useCopy } from './ui.tsx'

/** 一台服务器上的 Agent，和「这台电脑上的 Agent」一样用开关启用 */
export function MachineAgents({ client, machine, onError }: { client: ChatClient; machine: MachineInfo; onError: (message: string) => void }) {
  const { agents: mine } = useClientState(client)
  const [attaching, setAttaching] = useState<string>()
  const [prompt, setPrompt] = useState<{ code: string; prompt: string }>()
  const agents = machineAgents(machine, mine).filter((a) => isBridge(a.vendor) || !a.bot)

  async function attach(a: FoundAgent) {
    onError('')
    setAttaching(a.key)
    try {
      const r = await connectLocal(client, a)
      if (r?.agentId === undefined) setPrompt(r)
      else if (r.note) onError(r.note)
    } catch (e) {
      onError(e instanceof Error ? e.message : '接入失败')
    } finally {
      setAttaching(undefined)
    }
  }

  if (!agents.length && !machine.found.length) return <p className="hint small machine-empty">没找到 Agent。在上面装好并登录后，会自动出现。</p>
  return <>{prompt && <OrcaPrompt r={prompt} onClose={() => setPrompt(undefined)} />}<AgentRows agents={agents}>{(a) => (
    <div key={a.key} className="local-agent">
      <Avatar name={a.name} id={a.key} kind="agent" vendor={a.vendor} size={36} />
      <div className="row-main">
        <div className="contact-name">{a.name}</div>
        <div className="row-sub" title={localHint(a)}>{localHint(a)}<LocalAccess client={client} agent={a} onError={onError} /></div>
      </div>
      {isBridge(a.vendor)
        ? <LocalSwitch client={client} agent={a} disabled={!machine.online} onError={onError} />
        : <button className="btn ghost small" disabled={!machine.online || !!attaching} onClick={() => void attach(a)}>{attaching === a.key ? '正在接入…' : '接入'}</button>}
    </div>
  )}</AgentRows></>
}

/** 给出安装命令，等它连上来，再直接在这里打开上面的 Agent */
export function AddMachine({ client, onClose }: { client: ChatClient; onClose: () => void }) {
  const { machines } = useClientState(client)
  const [before] = useState(() => new Set(machines.map((m) => m.id)))
  const [command, setCommand] = useState('')
  const [failed, setFailed] = useState('')
  const { error, run } = useAsync()
  const { copied, copy } = useCopy()
  const added = machines.find((m) => !before.has(m.id))

  useEffect(() => void run(async () => setCommand((await client.machineCommand()).command)), [])

  if (added) {
    return (
      <Modal title={`「${added.name}」已连上`} onClose={onClose} wide>
        <p className="hint">打开开关就能用。以后在「通讯录」里管理。</p>
        {added.online ? <MachineAgents client={client} machine={added} onError={setFailed} /> : <p className="hint small">正在扫描…</p>}
        {failed && <div className="form-error" role="alert">{failed}</div>}
        <div className="modal-actions"><button className="btn" onClick={onClose}>完成</button></div>
      </Modal>
    )
  }
  return (
    <Modal title="添加 Linux 服务器" onClose={onClose} wide>
      <p className="hint">在服务器上，用平时跑 Agent 的那个用户运行：</p>
      <pre className="prompt">{command || ' '}</pre>
      {localOnly && <p className="hint small warn">现在用的是本机地址，别的机器访问不到，连不上来。</p>}
      {error && <div className="form-error" role="alert">{error}</div>}
      <p className="hint small">命令 30 分钟内有效，只能用一次。装好后开机自动运行，不用开放端口。能找到 Claude Code、Codex、Antigravity、DeepSeek Harness、OpenClaw 和 Hermes。</p>
      <div className="modal-actions">
        <span className="waiting-machine"><span className="spinner tiny" />等它连上来…</span>
        <button className="btn" disabled={!command} onClick={() => void copy(command)}>{copied ? '已复制 ✓' : '复制命令'}</button>
      </div>
    </Modal>
  )
}

export function MachineSettings({ client, machine, onClose }: { client: ChatClient; machine: MachineInfo; onClose: () => void }) {
  const [name, setName] = useState(machine.name)
  const { busy, error, run } = useAsync()
  const remove = () => run(async () => {
    if (!confirm(`移除「${machine.name}」？\n\n从它接进来的 Bot 会断开，聊天记录还在。以后再添加，要重新打开开关，会是新的 Bot。`)) return
    await client.removeMachine(machine.id)
    onClose()
  })
  return (
    <Modal title="服务器" onClose={onClose}>
      <form className="rename" onSubmit={(e) => { e.preventDefault(); void run(async () => { await client.renameMachine(machine.id, name); onClose() }) }}>
        <input className="input" aria-label="名字" placeholder="留空就用机器自己的名字" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn" disabled={busy || name.trim() === machine.name}>保存</button>
      </form>
      <p className="hint small">{machine.online ? '在线。' : '离线。开机并连上网后会自动恢复，期间的消息都留着。'}名字只有你看得到，留空就用机器自己的名字。</p>
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="modal-actions"><button className="btn ghost danger" disabled={busy} onClick={() => void remove()}>移除服务器</button></div>
    </Modal>
  )
}
