import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ConversationSummary, Member, StoredMessage } from '@agent-im/protocol'
import type { ChatClient } from '../lib/client.ts'
import type { Activity, Floor } from '../lib/room.ts'
import { convTitle } from '../lib/view.ts'
import type { Stage } from '../room/stage.ts'
import type { Actor, Scene } from '../room/tower.ts'
import { Avatar, personColor, vendorIcon } from './Avatar.tsx'
import { CardView } from './Cards.tsx'
import { Icon } from './ui.tsx'

const BUBBLE_MS = 7000
const LABEL: Record<Activity['doing'], string> = { idle: '待命', working: '在干活', waiting: '等待批准', done: '刚完成', failed: '没做成', offline: '离线' }

/** 气泡里只放一小段话，去掉代码块和格式符号 */
const plain = (text: string) => text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim()

export const actors = (conv: ConversationSummary, ids: string[]): Actor[] => ids.map((id) => {
  const m = conv.members.find((x) => x.id === id)!, agent = m.kind === 'agent'
  return { id, name: m.name, human: !agent, icon: agent ? vendorIcon(m.name, m.vendor) : undefined, color: agent ? '#64748b' : personColor(id) }
})
export const sceneOf = ({ conv, seats, doing }: Floor): Scene => Object.fromEntries(seats.agents.map((id) => {
  const d = doing.get(id)!
  return [id, { mood: d.doing, name: conv.members.find((m) => m.id === id)!.name, line: d.line, steps: d.steps }]
}))

/** 打开着的那一层：谁在干活、做到哪一步、谁在等你点头，都来自真实的消息 */
export function Room({ client, stage, floor, messages, onMention }: {
  client: ChatClient
  stage: Stage
  floor: Floor
  messages: StoredMessage[]
  onMention: (m: Member) => void
}) {
  const { conv, doing, seats, mine, waiting, working } = floor
  const tags = useRef(new Map<string, HTMLElement>())
  const panel = useRef<HTMLDivElement>(null)
  const crowd = useRef<string[]>([])
  crowd.current = waiting
  const rested = useRef<{ box: HTMLElement; x: number; y: number }>(undefined)
  const [picked, setPicked] = useState<string>()
  const [bubbles, setBubbles] = useState<{ key: number; from: string; text: string }[]>([])
  const me = client.me.id
  const byId = new Map(conv.members.map((m) => [m.id, m]))
  const cast = JSON.stringify([...seats.agents, '|', ...seats.people].map((id) => [id, byId.get(id)?.name]))
  const hiddenCount = conv.members.length - seats.agents.length - seats.people.length
  // 没点开别人时，自动把等我决定的、最早的那件摆到面前
  const shown = byId.get(picked ?? mine[0] ?? '')
  const activity = shown && doing.get(shown.id)
  const card = activity?.decision ?? activity?.task
  const asking = !!activity?.decision

  // ---------- 舞台 ----------

  // 要排在摆人之前：先走进这一层，再安排谁坐哪
  useLayoutEffect(() => {
    stage.enter(conv.id)
    stage.onPick = setPicked
    const place = () => {
      const { w: W, h: H } = stage.size
      type Box = { id: string; tag: HTMLElement; x: number; y: number; w: number; h: number }
      const said: Box[] = [], names: (Box & { rank: number })[] = []
      for (const [key, tag] of tags.current) {
        const p = stage.spotOf(key.slice(1))
        // 镜头推近时，画面外的就不标了
        const out = !p || p.x < -10 || p.x > W + 10 || p.y < -10 || p.y > H + 40 || (W > 640 && p.x < 78)
        tag.style.visibility = out ? 'hidden' : ''
        if (out) continue
        const half = tag.offsetWidth / 2
        const x = Math.min(Math.max(p.x, half + 6), W - half - 6)
        const y = Math.max(p.y, tag.offsetHeight + 6)
        tag.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`
        // 气泡在所有名牌上面，不然话会被旁边的名字压住
        tag.style.zIndex = String(key[0] === 'b' ? 1100 : 1000 - Math.round(p.far * 10))
        const box = { id: key.slice(1), tag, x, y, w: tag.offsetWidth, h: tag.offsetHeight }
        if (key[0] === 'b') said.push(box)
        else names.push({ ...box, rank: (tag.matches('.on, .is-waiting') ? 0 : tag.matches('.is-working') ? 100 : 200) + p.far })
      }
      // 几个人同时说话、气泡叠到一起时，只留最新的，被挡的人改回显示名字
      const kept: typeof said = []
      for (const b of said.sort((a, b) => Number(b.tag.dataset.seq) - Number(a.tag.dataset.seq))) {
        const covered = kept.some((k) => Math.abs(k.x - b.x) < (k.w + b.w) / 2 && k.y - k.h < b.y && b.y - b.h < k.y)
        b.tag.style.visibility = covered ? 'hidden' : ''
        tags.current.get(`t${b.id}`)?.classList.toggle('back', covered)
        if (!covered) kept.push(b)
      }
      // 人多时名牌会叠成一团：先放点开的、等批准的，再放在干活的，最后是离得近的；叠上的先不显示，点小人一样能看
      const placed: typeof names = []
      for (const b of names.sort((a, b) => a.rank - b.rank)) {
        // 藏起来的要多空出几像素才放回来，免得镜头轻轻一晃就闪
        const room = b.tag.dataset.away ? 5 : -3
        const away = placed.some((k) => Math.abs(k.x - b.x) < (k.w + b.w) / 2 + room && Math.abs(k.y - b.y) < (k.h + b.h) / 2 + room)
        if (away) b.tag.dataset.away = '1'
        else {
          delete b.tag.dataset.away
          if (!b.tag.matches('.under:not(.back)')) placed.push(b)
        }
        b.tag.style.visibility = away ? 'hidden' : ''
      }
      // 卡片摆在小人右边；窄屏固定在底部，由样式决定
      const box = panel.current, p = box && stage.spotOf(box.dataset.who!)
      if (box) box.style.visibility = p || W <= 640 ? '' : 'hidden'
      if (box && p && W > 640) {
        const w = box.offsetWidth, h = box.offsetHeight
        // 有几个人站在一起等，就摆到最右边那个的右边，谁也不挡
        const edge = Math.max(p.x, ...(box.classList.contains('asking') ? crowd.current : []).map((id) => stage.spotOf(id)?.x ?? 0))
        const x = Math.max(12, edge + 78 + w < W - 12 ? edge + 78 : p.x - 86 - w), y = Math.min(Math.max(56, p.y - 10), H - h - 14)
        // 小幅晃动不跟，按钮要停得住；鼠标移上去后更不能动
        const old = rested.current
        if (old?.box !== box || (Math.hypot(x - old.x, y - old.y) > 16 && !box.matches(':hover')) || old.y + h > H - 8) {
          rested.current = { box, x, y }
          box.style.transform = `translate(${x}px, ${y}px)`
        }
      } else if (box) {
        box.style.transform = ''
        rested.current = undefined
      }
    }
    stage.onFrame.add(place)
    return () => {
      stage.onFrame.delete(place)
      stage.onPick = undefined
    }
  }, [stage])

  // 真的在看才算已读
  useEffect(() => {
    const read = () => { if (document.hasFocus()) client.markRead(conv.id) }
    read()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [client, conv.id, conv.lastSeq])

  const title = convTitle(conv, me)
  useLayoutEffect(() => stage.setTitle(title), [title])
  useLayoutEffect(() => {
    stage.setCast(actors(conv, seats.agents), actors(conv, seats.people))
  }, [cast])
  useLayoutEffect(() => {
    stage.setScene(sceneOf(floor))
  }, [doing, cast])
  useEffect(() => stage.focus(shown?.id), [shown?.id, asking])
  useEffect(() => { if (picked && !byId.has(picked)) setPicked(undefined) })

  // 新消息：说话的人头上冒气泡，纸飞机飞给收到的 Agent
  const heard = useRef(messages.at(-1)?.seq ?? 0)
  useEffect(() => {
    const fresh = messages.filter((m) => m.seq > heard.current)
    if (!fresh.length) return
    heard.current = fresh.at(-1)!.seq
    for (const m of fresh.slice(-6)) {
      if (!m.body) continue
      const text = plain(m.body.text) || (m.body.attachments?.length ? `[文件] ${m.body.attachments[0]!.name}` : '')
      stage.send(m.senderId, m.deliveries?.map((d) => d.agentId) ?? m.mentions)
      if (!text) continue
      setBubbles((b) => [...b.filter((x) => x.from !== m.senderId), { key: m.seq, from: m.senderId, text }].slice(-4))
      setTimeout(() => setBubbles((b) => b.filter((x) => x.key !== m.seq)), BUBBLE_MS)
    }
  }, [messages])

  const hold = (key: string) => (el: HTMLElement | null) => { if (el) tags.current.set(key, el); else tags.current.delete(key) }
  return (
    <>
      <div className="room-state" role="status">
        {waiting.length > 0 && <span className="wait">{mine.length ? `${mine.length} 个等你决定` : `${waiting.length} 个等主人决定`}</span>}
        <span>{working ? `${working} 个在干活` : waiting.length ? '' : '都闲着'}</span>
        {hiddenCount > 0 && <span>还有 {hiddenCount} 位没坐下</span>}
      </div>

      {[...seats.agents, ...seats.people].map((id) => {
        const m = byId.get(id)!
        const d = doing.get(id)
        const said = bubbles.some((b) => b.from === id)
        return (
          <button key={id} ref={hold(`t${id}`)} className={`room-tag is-${d?.doing ?? 'human'} ${said ? 'under' : ''} ${shown?.id === id ? 'on' : ''}`} aria-label={`${m.name}，${d ? `${LABEL[d.doing]} ${d.line}` : '成员'}`}
            onClick={() => setPicked(picked === id ? undefined : id)}>
            {d && <i />}
            <b>{id === me ? '你' : m.name}</b>
            {d?.doing === 'waiting' && m.ownerId !== me && <span>等 {m.ownerName ?? '主人'} 决定</span>}
          </button>
        )
      })}
      {bubbles.map((b) => byId.has(b.from) && <div key={b.key} ref={hold(`b${b.from}`)} data-seq={b.key} className="room-bubble" aria-hidden="true"><p>{b.text}</p></div>)}

      {shown && (
        <div className={asking ? 'room-panel asking' : 'room-panel'} ref={panel} data-who={shown.id} key={`${shown.id}${asking}`}>
          <div className="room-panel-head">
            <Avatar name={shown.name} id={shown.id} kind={shown.kind} avatar={shown.avatar} vendor={shown.vendor} size={26} />
            <b>{shown.name}</b>
            <span className="muted">{activity ? LABEL[activity.doing] : ''}</span>
            {shown.id !== me && <button className="icon-btn" title="在输入框里 @ 它" aria-label={`@${shown.name}`} onClick={() => onMention(shown)}><Icon name="at" size={16} /></button>}
            {picked && <button className="icon-btn" aria-label="关闭" onClick={() => setPicked(undefined)}><Icon name="close" size={16} /></button>}
          </div>
          {card ? <CardView key={card.seq} m={card} sender={shown} client={client} />
            : <p className="muted room-none">{shown.kind === 'human' ? (shown.id === me ? '这是你。在下面说句话，看纸飞机飞过去。' : '群成员') : '还没接过活，@ 它试试。'}</p>}
        </div>
      )}
    </>
  )
}
