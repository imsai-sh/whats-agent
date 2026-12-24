import { useEffect, useState } from 'react'
import { canCall, DESKTOP_APPS, VENDORS, WAKE_PROMPT_MAX, WAKERS, wakeSite, wokenByDesktop, type AgentInfo, type DesktopVendor, type LocalWaker, type Waker } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import { desktop } from '../lib/desktop.ts'
import { useClientState } from '../lib/view.ts'
import { Avatar } from './Avatar.tsx'
import { Icon, Modal, useAsync } from './ui.tsx'

/** 能在这台电脑上设置：Mac 上的新版桌面版 */
const able = !!desktop?.setWaker && desktop.platform === 'darwin'
const NAMES = (Object.keys(DESKTOP_APPS) as DesktopVendor[]).map((v) => VENDORS[v].label).join('、')

/** 可选，默认全关。整个账号一条：Bot 离线又叫不醒时，由一个本机 Agent 打开它的 App 去叫 */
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
    <Modal title="兜底唤醒" onClose={onClose}>
      <p className="hint"><span className="wake-tag">可选</span>Bot 离线又叫不醒时，让一个 Agent 打开它的 App 去叫。</p>
      <WakerPicker client={client} onConnect={onConnect} />
      <h4 className="wake-title">叫哪些 Bot</h4>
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
          <button className="link danger" disabled={busy} onClick={close}>关闭兜底</button>
        </div>
      )}
      {error && <div role="alert" className="form-error">{error}</div>}
    </Modal>
  )
}

/** 选由谁去叫，点一下就生效。接入 Bot 时也用它来引导 */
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
      <div className="wakers" role="radiogroup" aria-label="由谁去叫">
        {ways?.map(({ via, missing }) => {
          const checked = mine && on.via === via
          return (
            <button key={via} role="radio" aria-checked={checked} className={checked ? 'waker on' : 'waker'} disabled={busy || !!missing} onClick={() => pick(via)}>
              <Avatar name={WAKERS[via]} id={via} kind="agent" vendor={via} size={36} />
              <span className="row-main"><b>{WAKERS[via]}</b><span className="row-sub block">{missing ?? (via === 'codex' ? '后台进行' : '等你离开时')}</span></span>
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
  const [sent, setSent] = useState(false)
  const vendor = bot.vendor as DesktopVendor
  const blocked = !!via && !canCall(via, vendor)
  const active = !!via && !blocked && !!bot.fallback
  const calling = local?.working === vendor
  const failed = error || local?.errors[vendor]
  const saved = bot.wakePrompt ?? DESKTOP_APPS[vendor].prompt
  const [draft, setDraft] = useState<string>()
  const [open, setOpen] = useState(false)
  const prompt = (draft ?? saved).trim() || DESKTOP_APPS[vendor].prompt
  const site = wakeSite(prompt)
  /** 要打开的网站先在这台电脑上同意。旧版桌面版不认提示词 */
  const allowed = async () => !local || !desktop!.allowWakePrompt || (await desktop!.allowWakePrompt({ prompt }))
  // 试的是框里正写着的，不用先保存
  const test = () => void run(async () => {
    setSent(false)
    if (!(await allowed())) return
    await desktop!.testWaker!({ vendor, prompt })
    setSent(true)
  })
  const save = (value: string) => void run(async () => {
    if (value && !(await allowed())) return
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
            ? <span className="row-sub block failed" role="alert">没叫到：{failed}</span>
            : <span className="row-sub block">{blocked ? `${WAKERS[via]} 叫不了它，换一个试试` : !active ? '未打开' : calling ? '正在叫…' : sent ? '发出去了' : own ? `先用${own === '邮件' ? '' : ' '}${own}，没来再叫` : '离线就去叫'}</span>}
        </div>
        {active && <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>提示词</button>}
        {active && local && <button className="link" disabled={busy || !!local.working} onClick={test}>试一次</button>}
        <input type="checkbox" role="switch" className="switch" aria-label={`兜底唤醒 ${bot.name}`} checked={active} disabled={busy || !via || blocked}
          onChange={() => void run(() => client.setFallback(bot.id, !bot.fallback))} />
      </div>
      {active && open && (
        <div className="wake-prompt">
          <textarea aria-label={`叫醒 ${bot.name} 的提示词`} rows={8} maxLength={WAKE_PROMPT_MAX} placeholder={DESKTOP_APPS[vendor].prompt} value={draft ?? saved} disabled={busy} onChange={(e) => setDraft(e.target.value)} />
          <div className="wake-prompt-foot">
            <span className="row-sub">{local && !desktop!.allowWakePrompt ? '更新桌面版后才能用自己写的' : site ? `用浏览器打开 ${site.host}` : '要用网页版，就写上 https:// 网址'}</span>
            {prompt !== DESKTOP_APPS[vendor].prompt && <button className="link" disabled={busy} onClick={() => (bot.wakePrompt ? save('') : setDraft(undefined))}>恢复默认</button>}
            {prompt !== saved && <button className="btn small" disabled={busy} onClick={() => save(prompt)}>保存</button>}
          </div>
        </div>
      )}
    </div>
  )
}

/** 接入 Bot 时的开关，默认关。打开时还没选过由谁去叫，就在下面接着选 */
export function FallbackField({ client, value, onChange, onConnect }: { client: ChatClient; value: boolean; onChange: (on: boolean) => void; onConnect: () => void }) {
  const [ready] = useState(!!useClientState(client).desktopWake)
  return (
    <div className="access-field">
      <label>
        <span>兜底唤醒<span className="wake-tag">可选</span></span>
        <input type="checkbox" role="switch" className="switch" checked={value} onChange={(e) => onChange(e.target.checked)} />
      </label>
      <p className="row-sub">离线又叫不醒时，让你电脑上的 Agent 打开它的 App 去叫。</p>
      {value && !ready && <WakerPicker client={client} onConnect={onConnect} />}
    </div>
  )
}

/** 负责去叫的是不是这台电脑，和它正在做什么 */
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
