import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { DESKTOP_APPS, VENDORS, WAKERS, wokenByDesktop, type AgentInfo, type DesktopVendor, type SiteState } from '@agent-im/protocol'
import { desktop, useLocalWaker } from '../lib/desktop.ts'
import { Avatar } from './Avatar.tsx'
import { Icon } from './ui.tsx'

export type Side = 'info' | 'web'

const browser = desktop?.browser
const WIDTH = 'agent-im:site-width'

/** 这个 Bot 的网页能不能在侧边栏里打开：只有这台电脑上的 Claude Code 在守护时才用得上 */
export function useSite(bot?: AgentInfo) {
  const local = useLocalWaker()
  const vendor = bot && wokenByDesktop(bot.vendor) ? bot.vendor : undefined
  const host = vendor && DESKTOP_APPS[vendor].site
  if (!browser || !bot || !vendor || !host || local?.via !== 'claude' || !local.sites) return
  return { bot, vendor, host, login: local.sites[vendor], working: local.working === vendor, busy: !!local.working }
}
export type Site = NonNullable<ReturnType<typeof useSite>>

/** 侧边栏顶上：有网页的 Bot 能在「详情」和「网页」之间切换 */
export function SideHead({ side, title, onSide, onClose }: { side: Side; title: string; onSide?: (side: Side) => void; onClose: () => void }) {
  return (
    <div className="info-head">
      {onSide ? (
        <div className="segmented side-tabs" role="radiogroup" aria-label="侧边栏">
          <button role="radio" aria-checked={side === 'info'} onClick={() => onSide('info')}>详情</button>
          <button role="radio" aria-checked={side === 'web'} onClick={() => onSide('web')}>网页</button>
        </div>
      ) : <b>{title}</b>}
      <button className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="close" size={18} /></button>
    </div>
  )
}

/** 自带的浏览器。网页由桌面端盖在 .site-page 这一块上，这里只画它周围的，和它没打开时的说明 */
export function SitePanel({ site, onSide, onClose }: { site: Site; onSide: (side: Side) => void; onClose: () => void }) {
  const { bot, vendor, login } = site
  const page = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const [state, setState] = useState<SiteState | null>(null)
  const [error, setError] = useState('')
  const [width, setWidth] = useState(() => Number(localStorage.getItem(WIDTH)) || 480)
  const label = VENDORS[vendor].label

  useEffect(() => {
    const load = () => void browser!.state({ vendor }).then(setState, () => {})
    load()
    return browser!.onChange(load)
  }, [vendor])

  useLayoutEffect(() => {
    let last = ''
    const place = () => {
      const r = page.current!.getBoundingClientRect()
      // 网页总在最上面，有弹窗、菜单、大图挡到它时先让开
      const covered = [...document.querySelectorAll('.overlay, .popover, .lightbox')].some((e) => {
        const o = e.getBoundingClientRect()
        return o.right > r.left && o.left < r.right && o.bottom > r.top && o.top < r.bottom
      })
      const at = covered || r.width < 1 || r.height < 1 ? undefined : { x: r.x, y: r.y, width: r.width, height: r.height }
      const next = JSON.stringify(at) ?? ''
      if (next === last) return
      last = next
      void (at ? browser!.show({ vendor, at }) : browser!.hide()).catch(() => {})
    }
    place()
    const size = new ResizeObserver(place)
    size.observe(page.current!)
    const popups = new MutationObserver(place)
    popups.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('resize', place)
    return () => {
      size.disconnect()
      popups.disconnect()
      window.removeEventListener('resize', place)
      void browser!.hide()
    }
  }, [vendor])

  function drag(e: PointerEvent<HTMLDivElement>) {
    const el = e.currentTarget, from = e.clientX, start = panel.current!.offsetWidth
    let now = start
    el.setPointerCapture(e.pointerId)
    el.onpointermove = (m) => setWidth((now = Math.max(340, start + from - m.clientX)))
    el.onpointerup = el.onpointercancel = () => {
      el.onpointermove = el.onpointerup = el.onpointercancel = null
      localStorage.setItem(WIDTH, String(now))
    }
  }

  const act = (action: 'back' | 'reload' | 'stop') => void browser!.act({ vendor, action }).catch(() => {})
  const test = () => {
    setError('')
    void desktop!.testWaker!({ vendor, prompt: bot.wakePrompt ?? DESKTOP_APPS[vendor].prompt }).catch((e: Error) => setError(e.message))
  }
  const { step, result, trouble } = state ?? {}
  const working = step !== undefined
  const host = state?.host ?? site.host
  const away = host !== site.host && !host.endsWith(`.${site.host}`)
  const failed = result ? !result.ok && result.text : error

  return (
    <aside className="info site" ref={panel} style={{ '--site-width': `${width}px` } as CSSProperties} aria-label={`${label} 的网页`}>
      <div className="site-grip" onPointerDown={drag} />
      <SideHead side="web" title="网页" onSide={onSide} onClose={onClose} />
      <div className="site-bar">
        <button className="icon-btn" aria-label="后退" title="后退" disabled={working || !state?.canGoBack} onClick={() => act('back')}><Icon name="back" size={16} /></button>
        <button className="icon-btn" aria-label="重新载入" title="重新载入" disabled={working || !state} onClick={() => act('reload')}><Icon name="reload" size={15} /></button>
        <span className="site-host"><Icon name="lock" size={12} />{host}</span>
        <span className="site-status" role="status">
          {working ? <span className="site-text" title={step}><i>{WAKERS.claude}</i>{step}</span>
            : trouble || away ? null
              : failed ? <span className="site-text bad" title={failed}>{failed}</span>
                : login === 'in' ? <span className="site-text"><Icon name="check" size={13} />{result?.text ?? '已登录'}</span>
                  : <span className="site-text">{login ? '登录过期了，重新登录一次' : '登录一次，之后自动提醒'}</span>}
        </span>
        {working ? <button className="btn ghost small" onClick={() => act('stop')}>停下</button>
          : login === 'in' && !trouble && bot.fallback && <button className="btn ghost small" disabled={site.busy} title="现在就去看一次，停了就提醒它" onClick={test}>试一次</button>}
        {(working || state?.loading) && !trouble && <div className="site-line" />}
      </div>
      <div className="site-page" ref={page}>
        {(trouble || !state) && (
          <div className="site-trouble" role="status">
            <Avatar name={label} id={vendor} kind="agent" vendor={vendor} size={48} />
            <b>{!state ? `正在打开 ${label}` : trouble === 'down' ? `${label} 暂时连不上` : `${label} 没响应，正在重试`}</b>
            {state && <p>{trouble === 'down' ? `试了几次都没打开 ${host}，过一会儿再试。` : '一般几秒就好，不用管它。'}</p>}
            {trouble === 'down' && <button className="btn small" onClick={() => act('reload')}>重试</button>}
          </div>
        )}
      </div>
    </aside>
  )
}

/** 打开了守护却还没登录，或登录过期了：在聊天里提一句，点一下就去登录 */
export function SiteNotice({ site, onOpen }: { site: Site; onOpen: () => void }) {
  if (!site.bot.fallback || site.login === 'in') return null
  return (
    <div className="site-notice" role="status">
      <span>{site.login ? `${site.host} 的登录过期了，守护 Agent 提醒不了它` : `登录一次 ${site.host}，守护 Agent 才能提醒它`}</span>
      <button className="btn small" onClick={onOpen}>登录</button>
    </div>
  )
}
