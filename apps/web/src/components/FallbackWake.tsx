import { useEffect, useState } from 'react'
import { canCall, DESKTOP_APPS, VENDORS, WAKE_PROMPT_MAX, WAKERS, wokenByDesktop, type AgentInfo, type DesktopVendor, type LocalWaker, type Waker } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { desktop } from '../lib/desktop.ts'
import { useClientState } from '../lib/view.ts'
import { Avatar } from './Avatar.tsx'
import { Icon, Modal, useAsync } from './ui.tsx'

/** 能在这台电脑上设置：Mac 上的新版桌面版 */
const able = !!desktop?.setWaker && desktop.platform === 'darwin'
const NAMES = (Object.keys(DESKTOP_APPS) as DesktopVendor[]).map((v) => VENDORS[v].label).join('、')

/** 可选，默认全关。整个账号一个：Bot 有消息却没在收时，由一个本机 Agent 打开它的网页看一眼，停了就提醒它 */
export function FallbackWake({ client, onClose, onConnect }: { client: ChatClient; onClose: () => void; onConnect: () => void }) {
  const { desktopWake: on, agents } = useClientState(client)
  const bots = agents.filter((a) => wokenByDesktop(a.vendor))
  const { busy, error, run } = useAsync()
  const local = useLocalWaker()

  useEffect(() => void client.refresh().catch(() => {}), [client])

  const close = () => void run(async () => {
    await client.setDesktopWake(null)
    if (local) await desktop!.removeWaker!()
  })

  return (
    <Modal title="守护 Agent" onClose={onClose}>
      <p className="hint"><span className="wake-tag">可选</span>有新消息而 Bot 没在收时，它会去看一眼，停了就提醒。有 Webhook 的先用 Webhook。</p>
      <WakerPicker client={client} onConnect={onConnect} />
      <h4 className="wake-title">守护哪些 Bot</h4>
      {bots.length ? (
        <div className={on ? 'wake-bots' : 'wake-bots off'}>
          {bots.map((b) => <BotRow key={b.id} client={client} bot={b} via={on?.via} local={on ? local : null} />)}
        </div>
      ) : (
        <p className="hint small">接入 {NAMES} 后会出现在这里。</p>
      )}
      {on && (
        <div className="wake-foot">
          <span className={on.online ? 'wake-host on' : 'wake-host'}>{on.host} {on.online ? '在线' : '没开着 WhatsAgent'}</span>
          <button className="link danger" disabled={busy} onClick={close}>关闭守护</button>
        </div>
      )}
      {error && <div role="alert" className="form-error">{error}</div>}
    </Modal>
  )
}

/** 选由谁来守护，点一下就生效。接入 Bot 时也用它来引导 */
export function WakerPicker({ client, onConnect }: { client: ChatClient; onConnect: () => void }) {
  const on = useClientState(client).desktopWake
  const { busy, error, run } = useAsync()
  const [ways, setWays] = useState<{ via: Waker; missing?: string }[]>()
  const local = useLocalWaker()

  useEffect(() => {
    if (!able) return
    const load = () => void desktop!.wakers!().then(setWays, () => setWays([]))
    load()
    return desktop!.onChange(load)
  }, [])

  // 在别处改过之后，这台电脑要过一会儿才知道
  const mine = !!on && !!local
  const pick = (via: Waker) => void run(async () => {
    if (mine && on.via === via) return
    if (!(await desktop!.allowWaker!({ via }))) return
    const token = await client.setDesktopWake({ via, host: 'Mac' })
    await desktop!.setWaker!({ via, token: token! })
  })

  if (!able)
    return (
      <div className="wake-empty">
        {on && <><Avatar name={WAKERS[on.via]} id={on.via} kind="agent" vendor={on.via} size={32} /><b>{WAKERS[on.via]}</b></>}
        <span className="row-sub">{on ? '要换一个，' : ''}{desktop?.platform === 'darwin' ? '先更新桌面版' : '在 Mac 桌面版里设置'}</span>
        {!desktop && !on && <a className="btn small" href="/download" target="_blank" rel="noopener">下载</a>}
      </div>
    )
  return (
    <>
      {ways?.length === 0 && (
        <div className="wake-empty">
          <span className="row-sub">还没有启用能操作电脑的 Agent</span>
          <button className="btn small" onClick={onConnect}>去启用</button>
        </div>
      )}
      <div className="wakers" role="radiogroup" aria-label="由谁来守护">
        {ways?.map(({ via, missing }) => {
          const checked = mine && on.via === via
          return (
            <button key={via} role="radio" aria-checked={checked} className={checked ? 'waker on' : 'waker'} disabled={busy || !!missing} onClick={() => pick(via)}>
              <Avatar name={WAKERS[via]} id={via} kind="agent" vendor={via} size={36} />
              <span className="row-main"><b>{WAKERS[via]}</b><span className="row-sub block">{missing ?? (via === 'codex' || via === 'claude' ? '后台进行' : '等你离开时')}</span></span>
              {checked && <Icon name="check" size={16} />}
            </button>
          )
        })}
      </div>
      {error && <div role="alert" className="form-error">{error}</div>}
    </>
  )
}

function BotRow({ client, bot, via, local }: { client: ChatClient; bot: AgentInfo; via?: Waker; local: LocalWaker | null }) {
  const { busy, error, run } = useAsync()
  const [result, setResult] = useState<'sent' | 'busy'>()
  const vendor = bot.vendor as DesktopVendor
  const blocked = !!via && !canCall(via, vendor)
  const active = !!via && !blocked && !!bot.fallback
  const calling = local?.working === vendor
  const failed = error || local?.errors[vendor]
  // 自带的浏览器目前只有 Claude Code 会用。没登录过的，它改用 Chrome 里的插件
  const site = active && local?.via === 'claude' && desktop?.openSite ? DESKTOP_APPS[vendor].site : undefined
  const opened = !!local?.opened?.includes(vendor)
  const saved = bot.wakePrompt ?? DESKTOP_APPS[vendor].prompt
  const [draft, setDraft] = useState<string>()
  const [open, setOpen] = useState(false)
  const prompt = (draft ?? saved).trim() || DESKTOP_APPS[vendor].prompt
  // 试的是框里正写着的，不用先保存
  const test = () => void run(async () => {
    setResult(undefined)
    setResult((await desktop!.testWaker!({ vendor, prompt })) ?? 'sent')
  })
  const save = (value: string) => void run(async () => {
    await client.setWakePrompt(bot.id, value)
    setDraft(undefined)
  })
  const own = bot.webhook ? 'Webhook' : bot.wakeEmail && !bot.wakeUnverified ? '邮件' : ''
  return (
    <div className="wake-item">
      <div className="wake-bot">
        <Avatar name={bot.name} id={bot.id} kind="agent" vendor={bot.vendor} size={36} />
        <div className="row-main">
          <b>{bot.name}</b>
          {active && failed && !calling
            ? <span className="row-sub block failed" role="alert">没成功：{failed}</span>
            : <span className="row-sub block">{blocked ? `${WAKERS[via]} 守护不了它，换一个试试` : !active ? '未打开' : calling ? '正在看…' : result ? (result === 'busy' ? '它在忙，没打扰' : '已经提醒它') : own === 'Webhook' ? '先用 Webhook，没来再去看' : own ? '停了就提醒，不行再发邮件' : '停了就提醒'}</span>}
        </div>
        {site && <button className="link" title={opened ? `打开 ${site}` : `在 WhatsAgent 里登录 ${site}，之后就在这里提醒它`} disabled={busy} onClick={() => void run(() => desktop!.openSite!({ vendor }))}>{opened ? '网页' : '登录'}</button>}
        {active && <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>提示词</button>}
        {active && local && <button className="link" disabled={busy || !!local.working} onClick={test}>试一次</button>}
        <input type="checkbox" role="switch" className="switch" aria-label={`守护 ${bot.name}`} checked={active} disabled={busy || !via || blocked}
          onChange={() => void run(() => client.setFallback(bot.id, !bot.fallback))} />
      </div>
      {active && open && (
        <div className="wake-prompt">
          <textarea aria-label={`守护 ${bot.name} 的提示词`} rows={8} maxLength={WAKE_PROMPT_MAX} placeholder={DESKTOP_APPS[vendor].prompt} value={draft ?? saved} disabled={busy} onChange={(e) => setDraft(e.target.value)} />
          <div className="wake-prompt-foot">
            <span className="row-sub">写清楚打开哪里、怎么找到它、发什么</span>
            {prompt !== DESKTOP_APPS[vendor].prompt && <button className="link" disabled={busy} onClick={() => (bot.wakePrompt ? save('') : setDraft(undefined))}>恢复默认</button>}
            {prompt !== saved && <button className="btn small" disabled={busy} onClick={() => save(prompt)}>保存</button>}
          </div>
        </div>
      )}
    </div>
  )
}

/** 接入 Bot 时的开关，默认关。打开时还没选过由谁来守护，就在下面接着选 */
export function FallbackField({ client, value, onChange, onConnect }: { client: ChatClient; value: boolean; onChange: (on: boolean) => void; onConnect: () => void }) {
  const [ready] = useState(!!useClientState(client).desktopWake)
  return (
    <div className="access-field">
      <label>
        <span>守护 Agent<span className="wake-tag">可选</span></span>
        <input type="checkbox" role="switch" className="switch" checked={value} onChange={(e) => onChange(e.target.checked)} />
      </label>
      <p className="row-sub">有新消息而它没在收时，让你电脑上的 Agent 去提醒它。</p>
      {value && !ready && <WakerPicker client={client} onConnect={onConnect} />}
    </div>
  )
}

/** 负责守护的是不是这台电脑，和它正在做什么 */
function useLocalWaker() {
  const [waker, setWaker] = useState<LocalWaker | null>(null)
  useEffect(() => {
    if (!able) return
    const load = () => void desktop!.waker!().then(setWaker, () => {})
    load()
    return desktop!.onChange(load)
  }, [])
  return waker
}
