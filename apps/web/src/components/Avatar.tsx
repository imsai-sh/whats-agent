import { useState } from 'react'
import { VENDORS, type Member } from '@agent-im/protocol'
import { shortMachine } from '../lib/view.ts'

/** 压低了饱和度，和 iPhone 版用同一组：界面里鲜艳的颜色只留给 Bot 的图标 */
const COLORS = ['#6b7f9e', '#9e7468', '#5f8a7c', '#83789e', '#9a8560', '#94697a', '#5e8794', '#737a99']
/**
 * 各家的官方图标，取自官方安装包、官方仓库或官网；dots 是从截图里抠出的角色形象。文件名就是 vendor。
 * 图标铺满画布，圆角由 CSS 裁切。没有图标的（自定义 Agent）显示名字首字
 */
const VENDOR_ICONS = Object.fromEntries(
  Object.entries(import.meta.glob<string>('../assets/vendors/*', { eager: true, import: 'default', query: '?url' }))
    .map(([path, url]) => [path.match(/([^/]+)\.\w+$/)![1]!, url]),
)

function hash(s: string) {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

export const personColor = (id: string) => COLORS[hash(id) % COLORS.length]!
/** 临时参会的 Agent 没有登记是哪家的，从名字里认。名字常常省掉「Bot」 */
export const vendorIcon = (name: string, vendor?: string) =>
  VENDOR_ICONS[vendor ?? Object.keys(VENDORS).find((v) => name.includes(VENDORS[v as keyof typeof VENDORS].label.replace(/ Bot$/, ''))) ?? '']

export function Avatar({
  name,
  id,
  kind = 'human',
  avatar,
  vendor,
  size = 40,
  online,
  members,
}: {
  name: string
  id: string
  kind?: Member['kind'] | 'group'
  /** 人的头像编号 */
  avatar?: string
  vendor?: string
  size?: number
  online?: boolean
  /** 群聊头像用成员头像拼成 */
  members?: Member[]
}) {
  const [broken, setBroken] = useState<string>()
  if (kind === 'group' && members?.length) {
    const tiles = members.slice(0, 4)
    return (
      <span className="avatar collage" style={{ width: size, height: size }}>
        {tiles.map((m) => <Avatar key={m.id} name={m.name} id={m.id} kind={m.kind} avatar={m.avatar} vendor={m.vendor} size={Math.floor((size - 7) / 2)} />)}
      </span>
    )
  }
  const icon = kind === 'agent' ? vendorIcon(name, vendor) : undefined
  // 图片取不到（比如对方刚关掉）就显示名字首字
  const photo = avatar && avatar !== broken ? `/avatars/${avatar}` : undefined
  const bg = icon || photo ? undefined : kind === 'agent' ? '#64748b' : personColor(id)
  return (
    <span className={`avatar ${kind}`} style={{ width: size, height: size, fontSize: size * 0.42 }}>
      <span className={online === undefined ? 'avatar-face' : 'avatar-face cut'} style={{ background: bg }}>
        {icon || photo ? <img src={icon ?? photo} alt="" draggable={false} onError={() => setBroken(avatar)} /> : kind === 'group' ? '#' : (name.trim()[0] ?? '?').toUpperCase()}
      </span>
      {online !== undefined && <span className={`avatar-dot ${online ? 'on' : ''}`} />}
    </span>
  )
}

export const VENDOR_LABEL: Record<string, string> = Object.fromEntries(Object.entries(VENDORS).map(([v, { label }]) => [v, label]))

/** 名字后面的说明：别人的写「谁的 Bot」，自己的写是哪家的、在哪台机器上。名字和图标已经说清楚了就不显示 */
export function BotTag({ name, vendor, owner, machine }: { name: string; vendor?: string; owner?: string; machine?: string }) {
  const label = VENDOR_LABEL[vendor ?? ''] ?? 'Bot'
  const text = owner ? `${owner} 的 Bot` : [!name.includes(label) && label, machine && shortMachine(machine)].filter(Boolean).join(' · ')
  return text ? <span className="agent-tag" title={machine && `在 ${machine} 上运行`}>{text}</span> : null
}
