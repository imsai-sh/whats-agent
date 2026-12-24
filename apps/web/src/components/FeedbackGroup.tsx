import { useEffect, useState } from 'react'
import { Modal } from './ui.tsx'

/** 微信用户反馈群。二维码会过期，由服务器换，见 server/src/group.ts；没有或过期了就是 undefined */
export interface Group {
  expires: string
}

/** 每次打开账号菜单时看一眼：桌面版的窗口会连开好多天 */
export function useFeedbackGroup(open: boolean): Group | undefined {
  const [group, setGroup] = useState<Group>()
  useEffect(() => {
    fetch('/download/group.json', { cache: 'no-store' })
      .then(async (r) => setGroup(r.ok ? await r.json() : undefined))
      .catch(() => {})
  }, [open])
  return group
}

export function FeedbackGroup({ group: { expires }, onClose }: { group: Group; onClose: () => void }) {
  const [, month, day] = expires.split('-').map(Number)
  return (
    <Modal title="用户反馈群" onClose={onClose}>
      <p className="hint">用微信扫码进群。遇到问题、想要什么功能，直接说。</p>
      <div className="qr"><img src={`/download/group.png?${expires}`} alt="微信用户反馈群二维码" /></div>
      <p className="hint small center">{month} 月 {day} 日前有效</p>
    </Modal>
  )
}
