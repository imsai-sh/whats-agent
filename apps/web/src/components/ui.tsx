import { LOGO } from '@agent-im/protocol'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

const PATHS = {
  chat: 'M21 11.5a8 8 0 0 1-8 8H4l1.8-3A8 8 0 1 1 21 11.5zM9 11.5h.01M13 11.5h.01M17 11.5h.01',
  contacts: 'M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM12 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM8 17a4 4 0 0 1 8 0M2 8h3M2 16h3',
  me: 'M19.5 20.5v-1a5 5 0 0 0-5-5h-5a5 5 0 0 0-5 5v1M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  plus: 'M12 5v14M5 12h14',
  machine: 'M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 16v4M8 20h8',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  bot: 'M12 3v4M3 13H1M23 13h-2M9 13v2M15 13v2M7 7h10a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-5a4 4 0 0 1 4-4z',
  meeting: 'M4 6h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM16 10.5l6-3.5v10l-6-3.5',
  group: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1M16 4.5a3.5 3.5 0 0 1 0 6.3M18.5 14.2A5 5 0 0 1 22 19v1',
  panel: 'M6 4.5h12a2.5 2.5 0 0 1 2.5 2.5v10a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 17V7A2.5 2.5 0 0 1 6 4.5zM14.5 4.5v15',
  send: 'M12 19V5.5M6 11.5l6-6 6 6',
  back: 'M15 5l-7 7 7 7',
  right: 'M9 5l7 7-7 7',
  down: 'M5 9l7 7 7-7',
  close: 'M6 6l12 12M18 6L6 18',
  smile: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01',
  file: 'M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8L10 17a1.7 1.7 0 0 1-2.4-2.4l7.4-7.4',
  at: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM16 8v5.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  copy: 'M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM4 15V4a1 1 0 0 1 1-1h11',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  checks: 'M1.5 12.5L6 17l9.5-9.5M11 15.5l1.5 1.5L22 7.5',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7.5V12l3 2',
  alert: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7.5v5.5M12 16.5h.01',
  pin: 'M9 4h6l-.7 6 3.2 3.5v1.5h-11v-1.5L9.7 10 9 4zM12 15v6',
  gear: 'M4 7h9M19 7h1M4 17h1M11 17h9M16 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM8 19.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  home: 'M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1v-8z',
  code: 'M8 7l-5 5 5 5M16 7l5 5-5 5',
  logout: 'M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9',
  bell: 'M18 9a6 6 0 0 0-12 0c0 6-2 6-2 8h16c0-2-2-2-2-8M10 21h4',
  download: 'M12 4v11M7 11l5 5 5-5M4 20h16',
  read: 'M4 12.5l4.5 4.5L20 6',
  link: 'M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L12 5.6M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2',
  stop: 'M7 7h10v10H7z',
  edit: 'M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4',
  room: 'M12 3l8.5 4.7v8.6L12 21l-8.5-4.7V7.7L12 3zM3.5 7.7L12 12.4l8.5-4.7M12 12.4V21',
  tower: 'M5 21V6l7-3 7 3v15M3 21h18M5 11h14M5 16h14',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z',
} as const

export type IconName = keyof typeof PATHS

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  )
}

export function Logo({ size = 24 }: { size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox={LOGO.viewBox} aria-hidden="true"><path fill="currentColor" fillRule="evenodd" d={LOGO.path} /></svg>
}

/** 复制，并短暂显示"已复制" */
export function useCopy() {
  const [copied, setCopied] = useState(false)
  async function copy(text: string) {
    if (navigator.clipboard) await navigator.clipboard.writeText(text)
    else {
      // 用 http 加 IP 打开时浏览器不提供剪贴板接口，退回老办法
      const el = Object.assign(document.createElement('textarea'), { value: text })
      document.body.append(el)
      el.select()
      document.execCommand('copy')
      el.remove()
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return { copied, copy }
}

export type Point = { x: number; y: number }

/** 菜单、表情、名片共用的浮层：贴着触发点弹出，超出窗口时往回收 */
export function Popover({ at, onClose, children, className = '', label }: {
  at: Point
  onClose: () => void
  children: ReactNode
  className?: string
  label: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState(at)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const place = () => {
      const { offsetWidth: w, offsetHeight: h } = ref.current!
      setPos({
        x: Math.max(8, Math.min(at.x, innerWidth - w - 8)),
        y: at.y + h + 8 > innerHeight ? Math.max(8, Math.min(at.y, innerHeight) - h - 8) : at.y,
      })
    }
    place()
    // 手机收起键盘也会触发 resize，只重新定位，不关闭
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [at.x, at.y])

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    ref.current!.focus()
    const outside = (e: Event) => { if (!ref.current?.contains(e.target as Node)) close.current() }
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      close.current()
      before?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [])

  return (
    <div ref={ref} role="dialog" aria-label={label} tabIndex={-1} className={`popover ${className}`} style={{ left: pos.x, top: pos.y }}>
      {children}
    </div>
  )
}

/** Bot 在哪台机器上。云端的没有 */
export function MachineTag({ name }: { name?: string }) {
  return name ? <span className="machine" title={`在 ${name} 上运行`}><Icon name="machine" size={12} /><span>{name}</span></span> : null
}

export function MenuItem({ icon, children, danger, onClick }: { icon: IconName; children: ReactNode; danger?: boolean; onClick: () => void }) {
  return (
    <button className={danger ? 'menu-item danger' : 'menu-item'} onClick={onClick}>
      <Icon name={icon} size={18} />
      {children}
    </button>
  )
}

/** 从元素下方弹出 */
export function below(el: Element, gap = 6): Point {
  const r = el.getBoundingClientRect()
  return { x: r.left, y: r.bottom + gap }
}

export function Switch({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="switch-row">
      <span className="row-main">
        {label}
        {hint && <span className="row-sub block">{hint}</span>}
      </span>
      <input type="checkbox" role="switch" className="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  )
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className={`modal ${wide ? 'wide' : ''}`}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  )
}

export function useAsync() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true)
    setError('')
    try {
      return await fn()
    } catch (e: any) {
      setError(e?.message ?? String(e))
      return undefined
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}
