import { LOGO } from '@agent-im/protocol'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { PATHS, type IconName } from '../lib/icons.ts'

export type { IconName }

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

export function Switch({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <label className="switch-row">
      <span className="row-main">
        {label}
        {hint && <span className="row-sub block">{hint}</span>}
      </span>
      <input type="checkbox" role="switch" className="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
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
