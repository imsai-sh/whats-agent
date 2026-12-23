import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Member } from '@agent-im/protocol'
import { withOpenCards, type ChatClient } from '../lib/client.ts'
import { FLOORS, floorOf, isFloor, stack, type Floor, type Seating } from '../lib/room.ts'
import { convTitle, useClientState, useNow } from '../lib/view.ts'
import { Stage } from '../room/stage.ts'
import type { FloorInfo } from '../room/tower.ts'
import { Composer } from './Composer.tsx'
import { actors, Room, sceneOf } from './Room.tsx'
import { Icon } from './ui.tsx'
import { Badge } from './Workspace.tsx'

/** 一层楼现在怎么样，用一句话说 */
function status(f: Floor) {
  if (f.mine.length) return `${f.mine.length} 个等你决定`
  if (f.waiting.length) return `${f.waiting.length} 个等主人决定`
  if (f.working) return `${f.working} 个在干活`
  return [...f.doing.values()].every((d) => d.doing === 'offline') ? '都离线' : '都闲着'
}
const tone = (f: Floor) => (f.waiting.length ? 'is-waiting' : f.working ? 'is-working' : '')

/** 谁坐哪、哪个群在几楼，定了就尽量不动。去聊天转一圈再回来，楼层也还是原来的 */
const places = new WeakMap<ChatClient, { seating: Map<string, Seating>; order: string[] }>()

/** 搭好的楼留着：离开「现场」再回来，直接接着画，不用重搭 */
let kept: { client: ChatClient; stage: Stage; ready: Promise<void> } | undefined
function borrow(client: ChatClient, floors: FloorInfo[]) {
  if (kept && (kept.client !== client || kept.stage.lost)) {
    kept.stage.dispose()
    kept = undefined
  }
  if (kept) return kept
  const stage = new Stage(matchMedia('(prefers-reduced-motion: reduce)').matches)
  const mine = (kept = { client, stage, ready: stage.prepare(floors) })
  // 没搭成的不留，下次重来
  mine.ready.catch(() => { if (kept === mine) kept = undefined })
  return mine
}

/** 「现场」：整栋楼，一层是一个群。点一层，镜头进到那个房间里 */
export default function Live({ client, open, draft, onDraft, onOpen, onTower, onBack, onChat, onNewGroup }: {
  client: ChatClient
  /** 打开着的那一层，没有就是看整栋楼 */
  open: string | null
  draft: string
  onDraft: (id: string, text: string) => void
  onOpen: (id: string) => void
  onTower: () => void
  onBack: () => void
  onChat: (id: string) => void
  onNewGroup: () => void
}) {
  const state = useClientState(client)
  const me = client.me.id
  const minute = Math.floor(useNow(true) / 30_000) * 30_000
  const host = useRef<HTMLDivElement>(null)
  const signs = useRef(new Map<string, HTMLElement>())
  const mention = useRef<((m: Member) => void) | null>(null)
  const [stage, setStage] = useState<Stage>()
  const [broken, setBroken] = useState(false)
  const [hover, setHover] = useState<string>()

  if (!places.has(client)) places.set(client, { seating: new Map(), order: [] })
  const place = places.get(client)!
  const { floors, more } = useMemo(() => {
    const all = state.conversations.filter((c) => isFloor(c) || c.id === open).map((c) => floorOf(c, withOpenCards(state, c.id), me, minute, place.seating.get(c.id)))
    const ids = stack(all, place.order, open ?? undefined)
    return { floors: ids.map((id) => all.find((f) => f.conv.id === id)!), more: all.length - ids.length }
  }, [state.conversations, state.messages, state.open, minute, open, me])
  const current = floors.find((f) => f.conv.id === open)

  const infos = (): FloorInfo[] => floors.map((f) => ({ id: f.conv.id, title: convTitle(f.conv, me), agents: actors(f.conv, f.seats.agents), humans: actors(f.conv, f.seats.people), scene: sceneOf(f) }))

  const latest = useRef({ onOpen, onTower, infos })
  latest.current = { onOpen, onTower, infos }
  useEffect(() => {
    let stop: (() => void) | undefined, gone = false
    // 先让页面和转圈画出来，再动手搭楼
    const timer = setTimeout(async () => {
      try {
        const { stage: s, ready } = borrow(client, latest.current.infos())
        await ready
        if (!gone) stop = show(s)
      } catch {
        if (!gone) setBroken(true)
      }
    }, 30)
    return () => {
      gone = true
      clearTimeout(timer)
      stop?.()
    }
  }, [client])

  /** 把搭好的楼放进界面，返回怎么撤下来 */
  function show(s: Stage) {
    const el = host.current!
    s.onFloor = (id) => (id ? latest.current.onOpen(id) : latest.current.onTower())
    s.onHover = setHover
    const hang = () => {
      for (const [id, sign] of signs.current) {
        const p = s.floorSpot(id), { offsetWidth: w, offsetHeight: h } = sign
        const out = !p || p.y < h / 2 + 4 || p.y > s.size.h - h / 2 - 4
        sign.style.visibility = out ? 'hidden' : ''
        // 牌子挂在楼的左边；窄屏放不下，就贴着屏幕左边
        if (p) sign.style.transform = `translate(${Math.max(10, p.x - w - 14)}px, ${p.y - h / 2}px)`
      }
    }
    s.onFrame.add(hang)
    const theme = () => {
      const back = getComputedStyle(el).backgroundColor
      const [r = 0, g = 0, b = 0] = back.match(/[\d.]+/g)?.map(Number) ?? []
      s.setTheme(r + g + b < 380)
    }
    theme()
    const media = matchMedia('(prefers-color-scheme: dark)')
    const watch = new MutationObserver(theme)
    media.addEventListener('change', theme)
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    s.play(el)
    setStage(s)
    return () => {
      media.removeEventListener('change', theme)
      watch.disconnect()
      s.onFrame.delete(hang)
      s.onFloor = s.onHover = undefined
      s.pause()
      setStage(undefined)
    }
  }

  useLayoutEffect(() => {
    place.order = floors.map((f) => f.conv.id)
    for (const f of floors) place.seating.set(f.conv.id, f.seats)
    stage?.setFloors(infos())
  }, [stage, floors])
  useLayoutEffect(() => { if (!current) stage?.leave() }, [stage, !current])
  useEffect(() => stage?.hover(current ? undefined : hover), [stage, hover, !current])
  // 打开的群没了（被移出群、散会），退回整栋楼
  useEffect(() => { if (open && !current) onTower() }, [open, !current])

  const sum = (n: (f: Floor) => number) => floors.reduce((a, f) => a + n(f), 0)
  const mine = sum((f) => f.mine.length), working = sum((f) => f.working)
  const sub = current
    ? `${floors.indexOf(current) + 1} 楼 · ${current.conv.members.length} 位成员 · ${current.doing.size} 个 Bot`
    : floors.length ? `${floors.length} 层 · ${mine ? `${mine} 个等你决定 · ` : ''}${working ? `${working} 个在干活` : '都闲着'}` : '一层楼就是一个群'
  // 从高到低排，和楼一致
  const down = floors.toReversed()

  return (
    <div className="chat live">
      <header className="chat-head">
        {current && <button type="button" className="icon-btn chat-back" aria-label="返回" onClick={onBack}><Icon name="back" size={24} /></button>}
        <div className="chat-title">
          <div className="chat-name"><span>{current ? convTitle(current.conv, me) : '现场'}</span></div>
          <div className="chat-sub">{sub}</div>
        </div>
        {current && <button className="room-switch" title="打开这个群的聊天记录" onClick={() => onChat(current.conv.id)}><Icon name="chat" size={17} />聊天</button>}
      </header>
      <div className="room" ref={host} aria-label={current ? `${convTitle(current.conv, me)}的现场` : '整栋楼'}>
        {broken ? <div className="room-broken">这台设备打不开 3D 画面，请继续用聊天。</div> : (
          <>
            {!stage && <span className="spinner room-loading" />}
            {!floors.length && (
              <div className="room-empty">
                <h1>楼还空着</h1>
                <p>建一个带 Bot 的群，它就是这里的一层楼。</p>
                <button className="btn" onClick={onNewGroup}>创建群聊</button>
              </div>
            )}
            {!current && down.map((f) => (
              <button key={f.conv.id} ref={(el) => { if (el) signs.current.set(f.conv.id, el); else signs.current.delete(f.conv.id) }}
                className={`floor-sign ${tone(f)} ${hover === f.conv.id ? 'on' : ''}`} style={{ visibility: 'hidden' }}
                onPointerEnter={() => setHover(f.conv.id)} onPointerLeave={() => setHover(undefined)}
                onFocus={() => setHover(f.conv.id)} onBlur={() => setHover(undefined)} onClick={() => onOpen(f.conv.id)}>
                <b>{floors.indexOf(f) + 1}</b>
                <span className="floor-name">{convTitle(f.conv, me)}</span>
                <Badge n={client.unread(f.conv)} />
                <small><i />{status(f)}</small>
              </button>
            ))}
            {!current && more > 0 && <div className="room-state"><span>只显示了 {FLOORS} 个群，还有 {more} 个可以从聊天里进</span></div>}
            {current && (
              <nav className="lift" aria-label="楼层">
                <button aria-label="整栋楼" onClick={onTower}><Icon name="tower" size={18} /><span>整栋楼</span></button>
                {down.map((f) => (
                  <button key={f.conv.id} className={`${tone(f)} ${f === current ? 'on' : ''}`} aria-current={f === current ? 'true' : undefined}
                    aria-label={`${floors.indexOf(f) + 1} 楼，${convTitle(f.conv, me)}，${status(f)}`} onClick={() => onOpen(f.conv.id)}>
                    {floors.indexOf(f) + 1}<i /><span>{convTitle(f.conv, me)}<small>{status(f)}</small></span>
                  </button>
                ))}
              </nav>
            )}
            {stage && current && <Room key={current.conv.id} client={client} stage={stage} floor={current} messages={state.messages[current.conv.id] ?? []} onMention={(m) => mention.current?.(m)} />}
          </>
        )}
      </div>
      {current && <Composer key={current.conv.id} client={client} conv={current.conv} draft={draft} onDraft={(text) => onDraft(current.conv.id, text)} mentionRef={mention} onSent={() => {}} />}
    </div>
  )
}
