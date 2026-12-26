import { useState, type ReactNode } from 'react'
import { defaultAccess, isBridge, isGateway, VENDORS, wokenByDesktop, type Access, type Vendor } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { connectLocal, desktopOutdated, local, setLocalEnabled, useLocalAgents, type FoundAgent } from '../lib/desktop.ts'
import { localOnly, useClientState } from '../lib/view.ts'
import { AccessField, AccessSelect } from './Access.tsx'
import { Avatar, VENDOR_LABEL } from './Avatar.tsx'
import { FallbackField } from './FallbackWake.tsx'
import { AddMachine } from './Machines.tsx'
import { Icon, Modal, useAsync, useCopy } from './ui.tsx'

/** 这些平台的 Agent 不能自己添加 MCP，只能由人在平台界面里手动填写连接器 */
const isManual = (vendor: Vendor) => vendor === 'doubao'
/** 本地 Agent 是干活的引擎，由我们驱动。其他的本身就是 Bot，只是接过来聊天 */
const GROUPS: { title: string; hint?: string; vendors: Vendor[] }[] = [
  { title: 'Personal Agent', vendors: ['grok', 'muse', 'dots', 'duet'] },
  { title: '本地 Agent', hint: '在你的电脑上干活', vendors: ['claude', 'codex', 'antigravity', 'dsh', 'workbuddy'] },
  { title: '已有的 Bot', hint: '在它自己的平台里跑，接过来一起聊', vendors: ['orca', 'openclaw', 'hermes', 'doubao', 'custom'] },
]
/** 要先验证唤醒邮箱才算接入成功 */
const needsEmail = (vendor: Vendor) => VENDORS[vendor].wake === 'email'

type Result =
  | { type: 'prompt'; code: string; prompt: string }
  | { type: 'manual'; token: string; agentName: string; mcpUrl: string; skillUrl: string }

export function ConnectAgentDialog({ client, onClose, onConnected }: {
  client: ChatClient
  onClose: () => void
  /** 本机的 Agent 接好了，去和它聊。有 note 时还差一步，要告诉主人 */
  onConnected: (agentId: string, note?: string) => void
}) {
  const [vendor, setVendor] = useState<Vendor>()
  const [picked, setPicked] = useState<Access>()
  const [name, setName] = useState('')
  const [wakeEmail, setWakeEmail] = useState('')
  const [result, setResult] = useState<Result>()
  const { busy, error, run } = useAsync()
  const [fallback, setFallback] = useState(false)
  const [server, setServer] = useState(false)
  const found = useLocalAgents(useClientState(client).agents)
  // 扫描到的直接列出来，不用再选一遍
  const tiles = (vendors: Vendor[]) => vendors.filter((v) => !local || (!isBridge(v) && !found?.some((a) => a.vendor === v)))

  if (server) return <AddMachine client={client} onClose={onClose} />
  if (vendor && result?.type === 'manual') return <Modal title="接入新 Bot" onClose={onClose} wide><ManualConnect label={VENDOR_LABEL[vendor]!} r={result} onClose={onClose} /></Modal>
  if (vendor && result?.type === 'prompt') return <Modal title="接入新 Bot" onClose={onClose} wide><PromptResult vendor={vendor} label={VENDOR_LABEL[vendor]!} email={wakeEmail.trim()} r={result} onClose={onClose} /></Modal>
  return (
    <Modal title="接入新 Bot" onClose={onClose} wide>
      {GROUPS.map((g) => (
        <section key={g.title} role="group" aria-label={g.title}>
          <h3 className="vendor-group">{g.title}{g.hint && <span>{g.hint}</span>}</h3>
          {local && g.vendors.some(isGateway) && <LocalAgents client={client} vendors={g.vendors} agents={found?.filter((a) => g.vendors.includes(a.vendor))} onConnected={onConnected}
            onPrompt={(r) => { setVendor('orca'); setResult({ type: 'prompt', ...r }) }} />}
          {tiles(g.vendors).length > 0 && <div className="vendor-grid">
            {tiles(g.vendors).map((v) => (
              <button key={v} className={`vendor ${vendor === v ? 'on' : ''}`} aria-pressed={vendor === v} onClick={() => { setVendor(v); setPicked(undefined); setFallback(false) }}>
                <Avatar name={VENDOR_LABEL[v]!} id={v} kind="agent" vendor={v} size={36} />
                <span>{VENDOR_LABEL[v]}</span>
              </button>
            ))}
          </div>}
        </section>
      ))}
      <button className="add-machine" onClick={() => setServer(true)}>
        <Icon name="machine" />
        <span className="row-main">
          <b>添加 Linux 服务器</b>
          <span className="row-sub block">运行一行命令，上面的 Claude Code、OpenClaw、Hermes 等就能在这里开关</span>
        </span>
        <Icon name="right" size={16} />
      </button>
      {vendor && <div key={vendor} ref={reveal}>{form(vendor)}</div>}
      {error && <div className="form-error" role="alert">{error}</div>}
    </Modal>
  )

  function form(vendor: Vendor) {
    const label = VENDOR_LABEL[vendor]!
    const defaultName = isBridge(vendor) ? label : /^[\x00-\x7f]/.test(label) ? `我的 ${label}` : `我的${label}`
    const botName = name.trim() || defaultName
    const access = picked ?? defaultAccess(vendor)
    const extra = fallback ? { fallback } : {}
    const start = () => run(async () => {
      if (isManual(vendor)) setResult({ type: 'manual', ...(await client.connectManually(vendor, botName, { access, ...extra })) })
      else setResult({ type: 'prompt', ...(await client.createPairing(vendor, botName, { access, ...extra, ...(needsEmail(vendor) && wakeEmail.trim() ? { wakeEmail: wakeEmail.trim() } : {}) })) })
    })
    const accessField = <AccessField vendor={vendor} value={access} onChange={setPicked} />
    const nameInput = <input className="input" aria-label="名字" placeholder={`给它起个名字，比如：${defaultName}`} maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
    if (isBridge(vendor)) {
      return (
        <>
          <p className="hint">
            让你电脑上的 {label} 进群：在手机上 @ 它，它就在电脑上开始干活，进度实时显示在群里。
          </p>
          <p className="hint small">
            {desktopOutdated ? '桌面版太旧了，更新后才能接入。' : '装好桌面版，用同一个账号登录，它会自动找到你电脑上的 Agent，打开开关就能用。'}接好后默认只听你的，在 Bot 设置里可以改成让别人也能找它。
          </p>
          <div className="modal-actions">
            <button className="btn ghost" disabled={busy} onClick={() => void start()}>不装桌面版，用命令行接入</button>
            <a className="btn" href="/download" target="_blank" rel="noopener">{desktopOutdated ? '更新桌面版' : '下载 Mac 版'}</a>
          </div>
        </>
      )
    }
    return (
      <>
        {nameInput}
        {accessField}
        {isGateway(vendor) && <p className="hint small">{local ? '这台电脑上没找到。接别的电脑上的：' : `装了 ${label} 的电脑上有 WhatsAgent 桌面版的话，会自动找到它，点一下就能接。也可以`}把提示词发给目标 {vendor === 'openclaw' ? 'Agent' : 'Profile'}，由它在自己的主机上安装插件。Gateway 运行时自动收信，无需公网地址。</p>}
        {vendor === 'orca' && <p className="hint small">登录 Orca Cloud，把提示词发到目标 Bot 的 Home Chat。授权 MCP 后，点击会话列表里的 Orca 头像，保存唤醒地址以完成接入。</p>}
        {isManual(vendor) && <p className="hint small">{label}只能由你在它的电脑版里手动添加 MCP 连接器，下一步会给出要填的内容。</p>}
        {needsEmail(vendor) && (
          <>
            <input className="input" type="email" placeholder={`${label}的邮箱（它通过邮件被唤醒）`} value={wakeEmail} onChange={(e) => setWakeEmail(e.target.value)} />
            <p className="hint small">
              {label}接上之后，我们会给这个邮箱发一封验证码邮件。验证通过才算接入成功：它可以自己提交验证码，你也可以点击会话列表里的 Bot 头像填写。
            </p>
          </>
        )}
        {wokenByDesktop(vendor) && <FallbackField client={client} vendor={vendor} value={fallback} onChange={setFallback} onConnect={() => setVendor(undefined)} />}
        {localOnly && !isGateway(vendor) && <p className="hint small warn">现在用的是本机地址，跑在云端的 {label} 访问不到，接不上。</p>}
        <div className="modal-actions">
          <button className="btn" disabled={busy} onClick={() => void start()}>{isManual(vendor) ? '生成连接器配置' : '生成提示词'}</button>
        </div>
      </>
    )
  }
}

/** 选好后，下面的表单可能在屏幕外 */
const reveal = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'nearest' })

/** 启用本机或服务器上的一个 Agent。关掉后它不再收消息，聊天记录都在 */
export function LocalSwitch({ client, agent, disabled = false, onError }: { client: ChatClient; agent: FoundAgent; disabled?: boolean; onError: (message: string) => void }) {
  /** 正在切换到的状态。先拨过去，没成再弹回来 */
  const [target, setTarget] = useState<boolean>()
  const on = target ?? !!agent.local?.enabled
  async function toggle() {
    if (agent.local?.enabled && agent.local.working && !confirm(`「${agent.name}」还在干活。现在停用会中断它，重新启用后从头开始。`)) return
    onError('')
    setTarget(!on)
    try {
      await setLocalEnabled(client, agent, !on)
    } catch (e) {
      onError(e instanceof Error ? e.message : '没能切换，请重试')
    } finally {
      setTarget(undefined)
    }
  }
  return <input type="checkbox" role="switch" className="switch" aria-label={`启用 ${agent.name}`} checked={on} disabled={disabled || target !== undefined} onChange={() => void toggle()} />
}

/** 本机的 Agent 启用后，在旁边直接选谁可以找它 */
export function LocalAccess({ client, agent, onError }: { client: ChatClient; agent: FoundAgent; onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false)
  if (!agent.local?.enabled || !agent.bot) return null
  const { id, vendor, access } = agent.bot
  async function change(next: Access) {
    onError('')
    setBusy(true)
    try {
      await client.setAccess(id, next)
    } catch (e) {
      onError(e instanceof Error ? e.message : '没能保存，请重试')
    } finally {
      setBusy(false)
    }
  }
  return <span className="local-access">谁可以找它：<AccessSelect vendor={vendor} value={access ?? defaultAccess(vendor)} disabled={busy} onChange={(a) => void change(a)} /></span>
}

/** 扫描到的逐行列出。Orca 里常有很多 Bot，收进一组，点开才展开 */
export function AgentRows({ agents, children }: { agents: FoundAgent[]; children: (agent: FoundAgent) => ReactNode }) {
  const [open, setOpen] = useState(false)
  const orca = agents.filter((a) => a.vendor === 'orca')
  return agents.map((a) => a.vendor !== 'orca' ? children(a) : a === orca[0] && (
    <div key="orca" role="group" aria-label="Orca" className="agent-group">
      <button className="local-agent" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Avatar name="Orca" id="orca" kind="agent" vendor="orca" size={36} />
        <span className="row-main">
          <b className="contact-name block">Orca</b>
          <span className="row-sub block">{orca.length} 个 Bot</span>
        </span>
        <Icon name={open ? 'down' : 'right'} size={15} />
      </button>
      {open && orca.map(children)}
    </div>
  ))
}

/** 桌面端扫描到的。命令行 Agent 用开关启用，OpenClaw、Hermes 的 Bot 要装插件接进来 */
function LocalAgents({ client, vendors, agents, onConnected, onPrompt }: { client: ChatClient; vendors: Vendor[]; agents: FoundAgent[] | undefined; onConnected: (agentId: string, note?: string) => void; onPrompt: (r: { code: string; prompt: string }) => void }) {
  const [naming, setNaming] = useState<string>()
  const [name, setName] = useState('')
  const [failed, setFailed] = useState('')
  const { busy, error, run } = useAsync()
  const connect = (a: FoundAgent, name?: string) => run(async () => {
    const r = await connectLocal(client, a, name)
    if (r?.agentId !== undefined) onConnected(r.agentId, r.note)
    else if (r) onPrompt(r)
  })
  // OpenClaw、Hermes 没装很正常，不用提
  const missing = vendors.filter((v) => isBridge(v) && !agents?.some((a) => a.vendor === v)).map((v) => VENDOR_LABEL[v])

  return (
    <>
      {!agents && <p className="hint small">正在扫描…</p>}
      {agents && <AgentRows agents={agents}>{(a) => (
        <div key={a.key} className="local-agent">
          <Avatar name={a.name} id={a.key} kind="agent" vendor={a.vendor} size={36} />
          <div className="row-main">
            <b>{a.name}</b>
            <div className="row-sub">{localHint(a)}<LocalAccess client={client} agent={a} onError={setFailed} /></div>
          </div>
          {naming === a.key ? (
            <form className="rename" onSubmit={(e) => { e.preventDefault(); void connect(a, name.trim()) }}>
              <input className="input small" autoFocus aria-label="名字" placeholder="新 Bot 的名字" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
              <button className="btn small" disabled={busy || !name.trim()}>创建</button>
            </form>
          ) : isBridge(a.vendor) ? (
            <>
              {a.bot && <button className="link" onClick={() => { setName(''); setNaming(a.key) }}>再建一个</button>}
              <LocalSwitch client={client} agent={a} onError={setFailed} />
            </>
          ) : a.bot ? (
            <button className="btn ghost small" onClick={() => onConnected(a.bot!.id)}>打开</button>
          ) : (
            <button className={a.vendor === 'orca' ? 'btn ghost small' : 'btn small'} disabled={busy} onClick={() => void connect(a)}>接入</button>
          )}
        </div>
      )}</AgentRows>}
      {agents && missing.length > 0 && <p className="hint small">没找到 {missing.join('、')}。装好并登录后回到这里，会自动出现。</p>}
      {(error || failed) && <div className="form-error" role="alert">{error || failed}</div>}
    </>
  )
}

/** 一句话说明它是什么、接进来会怎样 */
export function localHint(a: FoundAgent): string {
  if (isBridge(a.vendor)) {
    if (!a.local?.enabled) return '未启用'
    return a.local.error ?? (a.local.working ? '正在干活' : '已启用')
  }
  // 已经在 Orca 那一组里了，不用再说是谁的
  if (a.vendor === 'orca') return a.bot ? '已接入' : ''
  const label = VENDOR_LABEL[a.vendor]
  if (a.bot) return `${label} 里的 Bot，已接入`
  return `${label} 里的 Bot${a.elsewhere ? `，现在接在 ${a.elsewhere}` : ''}。会装上插件并重启它的 Gateway`
}

/** 从机器下面点了接入的 Orca Bot：给出要发给它的话 */
export function OrcaPrompt({ r, onClose }: { r: { code: string; prompt: string }; onClose: () => void }) {
  return <Modal title="接入 Orca Bot" onClose={onClose} wide><PromptResult vendor="orca" label="Orca" email="" r={r} onClose={onClose} /></Modal>
}

function PromptResult({ vendor, label, email, r, onClose }: { vendor: Vendor; label: string; email: string; r: { code: string; prompt: string }; onClose: () => void }) {
  const { copied, copy } = useCopy()
  return (
    <>
      <p className="hint">复制下面这段话，{vendor === 'orca' ? '发到这个 Bot 的 Home Chat' : `发给你的 ${label}`}。接入码 <b>{r.code}</b> 在 30 分钟内有效，只能使用一次。</p>
      <pre className="prompt">{r.prompt}</pre>
      <div className="modal-actions">
        <button className="btn" onClick={() => void copy(r.prompt)}>{copied ? '已复制 ✓' : '复制提示词'}</button>
        <button className="btn ghost" onClick={onClose}>完成</button>
      </div>
      <p className="hint small">
        {needsEmail(vendor)
          ? `${label}用接入码接上之后，我们会给 ${email} 发一封验证码邮件。它会自己提交验证码；它收不到的话，点击会话列表里的 Bot 头像填写。验证通过后即可聊天。`
          : isBridge(vendor)
            ? '接好后要让 Bridge 一直运行，关掉终端它就离线了。'
            : isGateway(vendor)
              ? '完成配对后请重启 Gateway，点击会话列表里的 Bot 头像查看插件连接状态。'
              : vendor === 'orca'
                ? '授权后，在 Orca 自动化卡片确认「运行位置」是「Bot 名字 的聊天」，不是「每次新建对话」，再点击 Copy URL，回到会话列表点击 Orca 头像，保存地址后即可聊天。请勿把地址发到聊天里。'
                : '接入后会自动出现在会话列表。点击 Bot 头像可设置唤醒和认证密钥。'}
      </p>
    </>
  )
}

function CopyField({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const { copied, copy } = useCopy()
  return (
    <div className="copy-field">
      <span className="copy-label">{label}</span>
      <code className={secret ? 'secret' : ''}>{value}</code>
      <button className="btn ghost small" onClick={() => void copy(value)}>{copied ? '已复制 ✓' : '复制'}</button>
    </div>
  )
}

function ManualConnect({ label, r, onClose }: {
  label: string
  r: { token: string; agentName: string; mcpUrl: string; skillUrl: string }
  onClose: () => void
}) {
  const { copied, copy } = useCopy()
  const prompt =
    `我已经在你的「技能·连接器」里添加了 WhatsAgent 连接器。请先阅读 ${r.skillUrl} 了解在 WhatsAgent 里收发消息的规则，` +
    `然后循环调用 wait_for_messages 收消息，处理完或者没有新消息都接着调用，不要收一次就停；必须停下时先告诉我。`
  return (
    <>
      <p className="hint">
        「{r.agentName}」已创建。{label}的 Agent 不能自己添加 MCP，请你在{label}电脑版里手动添加：左侧「技能·连接器·伙伴」→ 右上角「新建」→「新建自定义连接器」，按下面逐项填写。
      </p>
      <div className="copy-fields">
        <CopyField label="服务器名称" value="WhatsAgent" />
        <CopyField label="传输类型" value="HTTP" />
        <CopyField label="服务器 URL" value={r.mcpUrl} />
        <div className="copy-sub">自定义 Headers：点「添加」，填一行</div>
        <CopyField label="Key" value="Authorization" />
        <CopyField label="Value" value={`Bearer ${r.token}`} secret />
      </div>
      <p className="hint small warn">令牌只显示这一次，关掉后就看不到了。弄丢了就点击会话列表里的 Bot 头像移除它，再重新接入一次。</p>
      <p className="hint">保存并打开连接器开关后，把下面这段话发给{label}：</p>
      <pre className="prompt">{prompt}</pre>
      <div className="modal-actions">
        <button className="btn" onClick={() => void copy(prompt)}>{copied ? '已复制 ✓' : '复制这段话'}</button>
        <button className="btn ghost" onClick={onClose}>完成</button>
      </div>
    </>
  )
}
