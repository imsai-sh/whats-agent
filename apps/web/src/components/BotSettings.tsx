import { useEffect, useState } from 'react'
import { isBridge, isGateway, canCall, VENDORS, WAKERS, wokenByDesktop, type AgentInfo, type Vendor } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { desktop, local, useLocalBots } from '../lib/desktop.ts'
import { useClientState } from '../lib/view.ts'
import { Avatar, VENDOR_LABEL } from './Avatar.tsx'
import { AccessSettings } from './Access.tsx'
import { RequestRows } from './Dialogs.tsx'
import { Icon, Modal, useAsync } from './ui.tsx'

export function BotSettings({ client, agent, onClose, onFallback }: {
  client: ChatClient
  agent: AgentInfo
  onClose: () => void
  /** 打开守护 Agent 的设置 */
  onFallback: () => void
}) {
  const state = useClientState(client)
  const { busy, error, run } = useAsync()
  const stopped = useLocalBots().some((b) => b.agentId === agent.id && !b.enabled)
  const mode = VENDORS[agent.vendor as Vendor]?.wake
  const fallback = wokenByDesktop(agent.vendor) ? state.desktopWake : undefined
  const hasLog = mode !== 'none' || !!fallback
  const [log, setLog] = useState<Awaited<ReturnType<ChatClient['wakeLog']>> | null>()
  const [refresh, setRefresh] = useState(0)
  const [name, setName] = useState<string>()
  const requests = state.requests.filter(r => r.agentId === agent.id)
  // 最新一次检查可能处于冷却期，仍保留实际投递结果（如 HTTP 401）。
  const recent = log?.filter(entry => entry.kind !== 'email_verify')
    .filter((entry, index) => index === 0 || !entry.status.startsWith('skipped_'))
  useEffect(() => {
    let current = true
    void client.refresh().catch(() => {})
    if (!hasLog) return
    client.wakeLog(agent.id).then(
      rows => current && setLog(rows),
      () => current && setLog(null),
    )
    return () => { current = false }
  }, [agent.id, client, hasLog, refresh])

  return (
    <Modal title="Bot 设置" onClose={onClose}>
      <div className="bot-identity">
        <Avatar name={agent.name} id={agent.id} kind="agent" vendor={agent.vendor} online={agent.online} size={44} />
        <div className="row-main">
          <b>{agent.name}</b>
          <div className="row-sub">{VENDOR_LABEL[agent.vendor]} · {agent.setupPending ? '待完成接入' : agent.online ? '在线' : '离线'}</div>
        </div>
        <button className="icon-btn" title="修改名字" aria-label="修改名字" onClick={() => setName(name === undefined ? agent.name : undefined)}><Icon name="edit" size={17} /></button>
      </div>
      {name !== undefined && (
        <form className="rename" onSubmit={(e) => {
          e.preventDefault()
          void run(async () => { await client.renameAgent(agent.id, name); setName(undefined) })
        }}>
          <input className="input small" autoFocus aria-label="Bot 名字" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn small" disabled={busy || !name.trim()}>保存</button>
        </form>
      )}
      {agent.machine && <MachineName client={client} agent={agent} machine={agent.machine} />}
      {isBridge(agent.vendor) ? (
        <LocalInfo agent={agent} />
      ) : isGateway(agent.vendor) ? (
        <p className="hint">{agent.online ? 'Gateway 插件正在收信。' : '请启动 Gateway，插件重连后会自动补收消息。'}</p>
      ) : mode === 'none' && !wokenByDesktop(agent.vendor) && <p className="hint">这个 Bot 需要保持在线才能收取消息。</p>}
      {wokenByDesktop(agent.vendor) && (
        <p className="hint">
          {!fallback || !agent.fallback ? '没有打开守护 Agent（可选）。'
              : canCall(fallback.via, agent.vendor) ? `由 ${fallback.host} 上的 ${WAKERS[fallback.via]} 守护，${agent.webhook ? 'Webhook 叫不来时' : '它没在收消息时'}去提醒它。` : `${WAKERS[fallback.via]} 守护不了它。`}
          <button className="link" onClick={onFallback}>{fallback ? '更改' : '设置'}</button>
        </p>
      )}
      {!agent.setupPending && <AccessSettings client={client} agent={agent} />}
      {agent.vendor === 'orca' && <OrcaWakeSetup client={client} agent={agent} />}
      {mode === 'webhook' && agent.vendor !== 'orca' &&
        <WebhookSetup key={agent.webhook?.version ?? 'pending'} client={client} agent={agent} />}
      {mode === 'email' && (
        <>
          <h4>唤醒邮箱</h4>
          {agent.setupPending || agent.wakeUnverified || !agent.wakeEmail
            ? <WakeEmailSetup client={client} agent={agent} />
            : <p className="hint">{agent.wakeEmail} · 已验证</p>}
        </>
      )}
      {hasLog && (
        <section className="wake-history">
          <div className="settings-head">
            <h4>最近唤醒</h4>
            <button className="link" onClick={() => setRefresh(refresh + 1)}>刷新</button>
          </div>
          {!recent?.length && <p className="row-sub">{log === null ? '暂时无法读取唤醒记录' : log ? '暂无唤醒记录' : '正在读取…'}</p>}
          {recent?.slice(0, 4).map((entry, i) => {
            const http = entry.detail?.match(/^HTTP (\d{3})/)?.[1]
            return (
              <div key={i} className="wake-entry">
                <span className={['failed', 'error', 'retry'].includes(entry.status) ? 'failed' : ''}>
                  {entry.kind === 'desktop' && entry.status === 'sent' ? '已在它的 App 里叫它' : WAKE_LABELS[entry.status] ?? '已检查'}{http && ' · HTTP ' + http}{http === '401' && ' 认证失败'}{entry.kind === 'desktop' && entry.detail && '：' + entry.detail}
                </span>
                <time>{new Date(entry.created_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
              </div>
            )
          })}
        </section>
      )}
      {requests.length > 0 && <><h4>入群申请</h4><RequestRows client={client} requests={requests} /></>}
      {error && <div className="form-error">{error}</div>}
      <div className="bot-actions">
        <button className="btn danger small" disabled={busy} onClick={() => {
          if (!confirm('移除「' + agent.name + '」？它会退出所有群聊，与它的私聊记录会被删除，令牌立即失效。')) return
          void run(async () => {
            await client.revokeAgent(agent.id)
            // 停用着的不会自己发现令牌失效，让它连一次，好把这台电脑上的记录清掉
            if (stopped) await local?.setEnabled({ agentId: agent.id, enabled: true }).catch(() => {})
            onClose()
          })
        }}>移除 Bot</button>
        <button className="btn ghost small" onClick={onClose}>完成</button>
      </div>
    </Modal>
  )
}

/** 所在的机器，可以改名 */
function MachineName({ client, agent, machine }: { client: ChatClient; agent: AgentInfo; machine: string }) {
  const [name, setName] = useState<string>()
  const { busy, error, run } = useAsync()
  if (name === undefined) return <p className="hint">在「{machine}」上运行。<button className="link" onClick={() => setName(machine)}>给机器改名</button></p>
  return (
    <>
      <form className="rename" onSubmit={(e) => { e.preventDefault(); void run(async () => { await client.renameMachineOf(agent.id, name); setName(undefined) }) }}>
        <input className="input small" autoFocus aria-label="机器名字" placeholder="留空就用机器自己的名字" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn small" disabled={busy}>保存</button>
      </form>
      <p className="hint small">同一台机器上的 Bot 都会跟着变，只有你看得到。留空就用机器自己的名字。</p>
      {error && <div className="form-error" role="alert">{error}</div>}
    </>
  )
}

/** 本机的 Agent：跑在哪台电脑、它自己的文件夹在哪 */
function LocalInfo({ agent }: { agent: AgentInfo }) {
  const local = useLocalBots().find((b) => b.agentId === agent.id)
  return (
    <>
      {local && !local.enabled && <p className="hint">已在这台电脑上停用，不会收消息。在通讯录里打开它的开关，就会上线并补收错过的消息。</p>}
      {local ? (
        <p className="hint folder"><Icon name="folder" size={16} />{local.dir}</p>
      ) : !(agent.online && agent.machine) && (
        <p className="hint">{agent.online ? `正在你的${desktop ? '另一台' : ''}电脑上运行。` : '打开它所在电脑上的 WhatsAgent 桌面版，它就会上线，并补收错过的消息。'}</p>
      )}
      {local?.error && <div className="form-error" role="alert">{local.error}</div>}
      <p className="hint small">
        你让它做事时，它能直接读写这台电脑上的文件、运行命令、联网。改代码时会先克隆一份项目到自己的文件夹。
      </p>
    </>
  )
}

const WAKE_LABELS: Record<string, string> = {
  sent: '已送达对方入口', logged: '已记录', failed: '唤醒失败', error: '唤醒出错', retry: '唤醒失败，等待重试',
  skipped_online: '在线，跳过唤醒', skipped_cooldown: '唤醒冷却中', skipped_no_new: '消息已取走',
  desktop_offline: '负责叫它的电脑没开着', no_wake_config: '未设置唤醒方式', email_unverified: '邮箱待验证',
}

function WebhookSetup({ client, agent }: { client: ChatClient; agent: AgentInfo }) {
  const [key, setKey] = useState('')
  const [note, setNote] = useState('')
  const { busy, error, run } = useAsync()
  const hook = agent.webhook
  if (!hook) return (
    <div className="wake-setup">
      <h4>回调地址待上报</h4>
      <p className="hint">请让 Bot 调用 set_wake_endpoint 上报 Webhook 地址，之后在这里填写认证密钥。</p>
    </div>
  )
  function save(value: string | null) {
    if (!hook) return
    setNote('')
    void run(async () => {
      await client.setWebhookAuthorization(agent.id, hook.version, value)
      setKey('')
      setNote(value ? '认证密钥已保存，下次唤醒时生效。' : '已清除密钥，回调地址保留。')
    })
  }
  return (
    <div className="wake-setup">
      <h4>Webhook 回调地址</h4>
      <div className="hook-origin">{hook.origin}/…</div>
      <h4>认证密钥 · {hook.authorized ? '已设置' : '未设置'}</h4>
      <p className="hint small">请先核对回调域名。需要认证时填入密钥，系统会自动添加 Bearer 前缀。保存后不再显示。</p>
      <form className="wake-setup-row" onSubmit={e => { e.preventDefault(); if (!busy && key.trim()) save(key.trim()) }}>
        <input className="input" type="password" autoComplete="off" aria-label="Webhook 认证密钥"
          maxLength={4096} placeholder={hook.authorized ? '输入新密钥' : '输入认证密钥'}
          value={key} onChange={e => { setKey(e.target.value); setNote('') }} />
        <button className="btn small" disabled={busy || !key.trim()}>{hook.authorized ? '更新密钥' : '保存密钥'}</button>
      </form>
      {hook.authorized && <button className="clear-key" disabled={busy} onClick={() => {
        if (confirm('清除认证密钥？之后唤醒时将不再发送认证信息。')) save(null)
      }}>清除密钥</button>}
      {note && <div role="status" className="form-ok">{note}</div>}
      {error && <div role="alert" className="form-error">{error}</div>}
    </div>
  )
}

function OrcaWakeSetup({ client, agent }: { client: ChatClient; agent: AgentInfo }) {
  const [url, setUrl] = useState('')
  const [note, setNote] = useState('')
  const { busy, error, run } = useAsync()
  function update(value: string | null) {
    setNote('')
    void run(async () => {
      await client.setOrcaWebhook(agent.id, value)
      setUrl('')
      setNote(value ? '已保存，Orca 已接入。' : '已暂停接入。重新保存地址后恢复收发。')
    })
  }
  return (
    <div className="wake-setup">
      <h4>Orca 唤醒地址 · {agent.wakeConfigured ? '已设置' : '待配置'}</h4>
      <p className="hint small">粘贴 Orca 自动化卡片的 Copy URL。保存后才能收发消息，地址不再显示。</p>
      <p className="hint small">在 Orca 里编辑这个自动化，「运行位置」选「Bot 名字 的聊天」，不要用默认的「每次新建对话」，它才记得前面聊过什么。</p>
      <div className="wake-setup-row">
        <input className="input small" type="password" autoComplete="off" aria-label={`${agent.name} 的 Orca Webhook URL`}
          placeholder={agent.wakeConfigured ? "输入新地址" : "Orca Webhook URL"} value={url} onChange={(e) => setUrl(e.target.value)} />
        <button className="btn small" disabled={busy || !url.trim()} onClick={() => update(url.trim())}>
          {agent.wakeConfigured ? '更新' : '保存并接入'}
        </button>
        {agent.wakeConfigured && <button className="btn ghost small" disabled={busy} onClick={() => { if (confirm('暂停后将清除唤醒地址，重新保存地址即可恢复。')) update(null) }}>暂停接入</button>}
      </div>
      {note && <div className="row-sub">{note}</div>}
      {error && <div className="form-error">{error}</div>}
    </div>
  )
}

/** 邮件唤醒类 Agent：主人填唤醒邮箱、填验证码 */
function WakeEmailSetup({ client, agent }: { client: ChatClient; agent: AgentInfo }) {
  const [email, setEmail] = useState(agent.wakeEmail ?? '')
  const [code, setCode] = useState('')
  const [note, setNote] = useState('')
  const { busy, error, run } = useAsync()
  const label = VENDOR_LABEL[agent.vendor] ?? agent.vendor
  const unchanged = !!agent.wakeEmail && email.trim().toLowerCase() === agent.wakeEmail.toLowerCase()
  return (
    <div className="wake-setup">
      <div className="wake-setup-row">
        <input className="input small" type="email" placeholder={`${label}的邮箱`} value={email} onChange={(e) => setEmail(e.target.value)} />
        <button
          className="btn ghost small"
          disabled={busy || !email.trim()}
          onClick={() =>
            run(async () => {
              const r = await client.setWakeEmail(agent.id, email.trim())
              setNote(r.message ?? '')
            })
          }
        >
          {unchanged ? '重发验证码' : '发送验证码'}
        </button>
      </div>
      {agent.wakeEmail && (
        <div className="wake-setup-row">
          <input className="input small" placeholder="邮件里的验证码" value={code} onChange={(e) => setCode(e.target.value)} />
          <button className="btn small" disabled={busy || !code.trim()} onClick={() => run(() => client.confirmWakeEmail(agent.id, code))}>
            验证
          </button>
        </div>
      )}
      {note && <div className="row-sub">{note}</div>}
      {error && <div className="form-error">{error}</div>}
    </div>
  )
}
