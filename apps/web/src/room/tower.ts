import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { roofGarden, THEMES } from './build.ts'
import { face, GREY, statue, type Mood } from './figure.ts'
import { FLOORS, lamps, lit, SLAB, STOREY } from './lamp.ts'
import { askingSpot, deskLayout, FRONT, ROOM, sofaLayout } from './plan.ts'
import { canvas, Desk, paintScreen, pile, shadowed, Shell, texture, tile, tileAt, TILES, type Materials, type Palette, type RoomSet, type Screen } from './set.ts'

export interface Actor { id: string; name: string; human: boolean; icon?: string; color: string }
export type Scene = Record<string, Screen>
/** 一层楼就是一个群 */
export interface FloorInfo { id: string; title: string; agents: Actor[]; humans: Actor[]; scene: Scene }

/** 一层摆满桌子要用的形状，人数一样的楼层共用 */
interface Furniture { parts: [keyof Materials, THREE.BufferGeometry][]; screens: THREE.BufferGeometry; aspect: number }

const COLS = 4, ROWS = 3, CELL = { w: 512, h: 128 }

/** 楼里的一层，缩略的样子：形状和单独打开时一样，只是人和桌子都并成了几块 */
class Storey {
  readonly group = new THREE.Group()
  private readonly shell: Shell
  /** 栏板的玻璃：半透明，不参与环境光遮蔽 */
  readonly glass: THREE.Mesh
  /** 点选用的大致范围，不画出来 */
  readonly zone: THREE.Mesh
  /** 离该在的位置还差多高，和当前的速度 */
  off = 0
  speed = 0
  lamp = 0
  busy = false
  asking = false
  hover = false
  /** 第几种布置 */
  look = 0
  out = 0
  private readonly crowd = new THREE.Group()
  private readonly screens = canvas(COLS * CELL.w, ROWS * CELL.h)
  private readonly image = texture(this.screens)
  private readonly plates = lit(new THREE.MeshStandardMaterial({ map: this.image, emissive: '#ffffff', emissiveMap: this.image, emissiveIntensity: 0.12, roughness: 0.6 }))
  private readonly tiles: THREE.InstancedMesh
  private drawn = ''

  info: FloorInfo
  private readonly tower: Tower

  constructor(info: FloorInfo, tower: Tower, look: number) {
    this.info = info
    this.tower = tower
    this.look = look
    this.shell = new Shell(tower.set)
    this.glass = new THREE.Mesh(tower.set.panes, tower.set.mats.glass)
    this.tiles = new THREE.InstancedMesh(tile, tower.set.mats.tile, TILES * 12)
    this.tiles.castShadow = true
    this.tiles.frustumCulled = false
    this.group.add(this.shell.group, this.glass, shadowed(new THREE.Mesh(tower.set.edge, tower.set.mats.paint)), this.tiles, this.crowd)
    this.zone = new THREE.Mesh(tower.zone)
    this.zone.userData.floor = info.id
  }

  show(info: FloorInfo) {
    this.info = info
    const moods = Object.values(info.scene).map((s) => s.mood)
    this.busy = moods.includes('working')
    this.asking = moods.includes('waiting')
    const key = JSON.stringify([info.agents, info.humans, info.scene])
    if (key === this.drawn) return
    this.drawn = key

    const { agents, humans, scene } = info, { tower } = this
    this.shell.dress(this.look, humans.length)
    this.crowd.clear()
    const put = (g: THREE.BufferGeometry, m: THREE.Material, x: number, z: number, turn: number) => {
      const mesh = new THREE.Mesh(g, m)
      mesh.castShadow = mesh.receiveShadow = true
      mesh.position.set(x, 0, z)
      mesh.rotation.y = turn
      this.crowd.add(mesh)
    }
    const { desk, seat, width } = deskLayout(agents.length)
    if (agents.length) {
      const f = tower.furniture(agents.length)
      for (const [mat, g] of f.parts) put(g, tower.set.mats[mat], 0, 0, 0)
      this.crowd.add(new THREE.Mesh(f.screens, this.plates))
      const c = this.screens.getContext('2d')!
      agents.forEach((a, i) => {
        c.save()
        c.translate((i % COLS) * CELL.w, Math.floor(i / COLS) * CELL.h)
        c.beginPath()
        c.rect(0, 0, CELL.w, CELL.h)
        c.clip()
        paintScreen(c, CELL.w, CELL.h, f.aspect, scene[a.id]!)
        c.restore()
      })
      this.image.needsUpdate = true
    }
    const asking = agents.filter((a) => scene[a.id]!.mood === 'waiting')
    let n = 0
    agents.forEach((a, i) => {
      const { mood, steps } = scene[a.id]!, s = statue(a.id, false, mood, '#fff'), skin = tower.skin(a, mood === 'offline')
      const k = asking.indexOf(a), p = k < 0 ? seat(i) : askingSpot(k, asking.length)
      put(s.body, tower.clay, p.x, p.z, p.turn)
      put(s.head!, skin.side, p.x, p.z, p.turn)
      put(s.face!, skin.front, p.x, p.z, p.turn)
      const d = desk(i), corner = new THREE.Matrix4().setPosition(pile(width).add(new THREE.Vector3(d.x, 0, d.z)))
      for (let t = 0; t < Math.min(steps, TILES); t++) this.tiles.setMatrixAt(n++, tileAt(t).premultiply(corner))
    })
    this.tiles.count = n
    this.tiles.instanceMatrix.needsUpdate = true
    const { seat: place } = sofaLayout(humans.length)
    humans.forEach((h, i) => {
      const p = place(i)
      put(statue(h.id, true, 'idle', h.color).body, tower.clay, p.x, p.z, p.turn)
    })
  }

  dispose() {
    this.tiles.dispose()
    this.image.dispose()
    this.plates.dispose()
  }
}

/** 弹簧一样的过渡：起步和停下都是软的 */
export function glide(s: { off: number; speed: number }, to: number, time: number, dt: number) {
  const w = 2 / time, x = w * dt, k = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x)
  const d = s.off - to, v = (s.speed + w * d) * dt
  s.speed = (s.speed - w * v) * k
  s.off = to + (d + v) * k
}

/** 整栋楼。打开其中一层时，上面的楼层升走，下面的沉下去 */
export class Tower {
  readonly group = new THREE.Group()
  readonly zone = new THREE.BoxGeometry(ROOM.w, STOREY, ROOM.d)
  /** 屋顶，和各层用同一套过渡 */
  private readonly roof = { group: new THREE.Group(), off: 0, speed: 0 }
  /** 楼下的草坪，跟着一楼走 */
  private readonly garden: THREE.Mesh
  readonly clay = lit(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.46, clearcoat: 0.3, clearcoatRoughness: 0.35 }))
  floors: Storey[] = []
  /** 一楼地面的高度 */
  base = 0
  private born = 0
  /** 还在一层层搭起来 */
  get building() { return this.born > 0 }
  private readonly furnished = new Map<number, Furniture>()
  private readonly looks = new Map<string, number>()
  private readonly skins = new Map<string, { side: THREE.MeshPhysicalMaterial; front: THREE.MeshPhysicalMaterial }>()
  private palette?: Palette

  readonly set: RoomSet

  constructor(set: RoomSet) {
    this.set = set
    const roof = new THREE.Mesh(roofGarden(), set.mats.outdoor)
    this.garden = new THREE.Mesh(set.garden, set.mats.outdoor)
    for (const m of [roof, this.garden]) m.castShadow = m.receiveShadow = true
    this.roof.group.add(roof)
    this.group.add(this.roof.group, this.garden)
  }

  index(id?: string) { return this.floors.findIndex((f) => f.info.id === id) }
  get airs() { return this.floors.map((f) => f.glass) }
  /** 每个群的布置定了就不变，相邻的几层不重样 */
  look(id: string) {
    if (!this.looks.has(id)) this.looks.set(id, this.looks.size % THEMES.length)
    return this.looks.get(id)!
  }
  get height() { return this.floors.length * STOREY }

  /** 换楼层名单。留下的楼层从原来的高度滑到新位置；active 那层的地面始终在 0 */
  setFloors(infos: FloorInfo[], active: number) {
    const was = new Map(this.floors.map((f, i) => [f.info.id, { f, y: this.base + i * STOREY + f.off }]))
    const top = this.base + this.height + this.roof.off
    const base = active < 0 ? this.base : -active * STOREY
    const fresh = !this.floors.length
    this.floors = infos.map((info, i) => {
      const old = was.get(info.id)
      was.delete(info.id)
      const f = old?.f ?? new Storey(info, this, this.look(info.id))
      if (old) f.off = old.y - base - i * STOREY
      else {
        this.group.add(f.group)
        f.off = fresh ? 0 : 24
      }
      f.show(info)
      return f
    })
    for (const { f } of was.values()) {
      this.group.remove(f.group)
      f.dispose()
    }
    this.base = base
    this.roof.off = fresh ? 0 : top - base - this.height
  }

  /** 进场：一层一层从上面落下来搭好 */
  build() {
    this.born = 0.001
    this.floors.forEach((f, i) => (f.off = 9 + i * 5))
    this.roof.off = 9 + this.floors.length * 5
  }

  /**
   * active 是打开的那一层（由真正的房间代替，这里不画）；apart 表示其他楼层该让开；open 是打开了多少。
   * 返回还有没有楼层在动。
   */
  update(dt: number, t: number, active: number, apart: number, open: number, calm: boolean) {
    const { floors } = this, light = this.palette?.lamp ?? { idle: 0, busy: 0, asking: 0, open: 0 }
    if (this.born) this.born += dt
    const spread = active >= 0 && !!apart
    let moving = false
    const step = (s: { off: number; speed: number }, i: number) => {
      const to = !spread || i === active ? 0 : i > active ? 17 + (i - active) * 2 : -30
      if (this.born && this.born < 0.12 * i) return
      if (calm) s.off = to
      else glide(s, to, spread ? 0.42 : 0.34, dt)
      if (Math.abs(s.off - to) > 0.01) moving = true
    }
    floors.forEach((f, i) => {
      step(f, i)
      const y = this.base + i * STOREY + f.off
      const away = spread && i !== active && Math.abs(f.off) > 16
      f.lamp = THREE.MathUtils.damp(f.lamp, f.asking ? light.asking : f.busy ? light.busy : light.idle, 4, dt)
      f.out = THREE.MathUtils.damp(f.out, f.hover && !spread ? 0.6 : 0, 9, dt)
      if (Math.abs(f.out - (f.hover && !spread ? 0.6 : 0)) > 0.005) moving = true
      f.group.position.set(Math.sin(FRONT) * f.out, y, Math.cos(FRONT) * f.out)
      f.group.visible = i !== active && !away
      f.zone.position.y = y + STOREY / 2 - SLAB
      f.zone.updateMatrixWorld()
      lamps.at.value[i] = away ? -1e4 : y
      lamps.power.value[i] = THREE.MathUtils.lerp(f.lamp + f.out * light.busy * 0.3, light.open, i === active ? open : 0)
    })
    for (let i = floors.length; i <= FLOORS; i++) lamps.at.value[i] = -1e4
    step(this.roof, floors.length)
    this.roof.group.position.y = this.base + this.height + this.roof.off
    this.roof.group.visible = floors.length > 0 && !(spread && this.roof.off > 16)
    const under = floors[0]?.off ?? 0
    this.garden.position.y = this.base - SLAB + (this.born ? 0 : under)
    this.garden.visible = floors.length > 0 && under > -16
    if (this.born && !moving && this.born > 1) this.born = 0
    return moving
  }

  paint(p: Palette) { this.palette = p }

  // ---------- 各层共用的形状和材质 ----------

  /** 提前做好一层要用的形状，每做完一件停一下，好让出主线程 */
  *warm({ id, agents, humans, scene }: FloorInfo) {
    const look = this.look(id)
    yield this.set.interior(look)
    yield this.set.sofa(humans.length, look)
    if (agents.length) yield this.furniture(agents.length)
    for (const a of agents) yield statue(a.id, false, scene[a.id]!.mood, '#fff')
    for (const h of humans) yield statue(h.id, true, 'idle', h.color)
  }

  furniture(n: number): Furniture {
    const old = this.furnished.get(n)
    if (old) return old
    const { desk: spot, width } = deskLayout(n), { mats } = this.set
    const bins = new Map<THREE.Material, THREE.BufferGeometry[]>(), screens: THREE.BufferGeometry[] = []
    let aspect = 1
    for (let i = 0; i < n; i++) {
      const desk = new Desk('', width, mats), at = spot(i)
      desk.group.position.set(at.x, 0, at.z)
      aspect = desk.aspect
      desk.group.updateMatrixWorld(true)
      desk.group.traverse((o) => {
        if (!(o instanceof THREE.Mesh) || o instanceof THREE.InstancedMesh) return
        const from = o.geometry as THREE.BufferGeometry
        const g = (from.index ? from.toNonIndexed() : from.clone()).applyMatrix4(o.matrixWorld)
        if (o === desk.front) {
          // 每张桌子的屏幕在大画布上各占一格
          const uv = g.attributes.uv!
          for (let k = 0; k < uv.count; k++) uv.setXY(k, ((i % COLS) + uv.getX(k)) / COLS, 1 - (Math.floor(i / COLS) + 1 - uv.getY(k)) / ROWS)
          return void screens.push(g)
        }
        const bin = bins.get(o.material as THREE.Material)
        if (bin) bin.push(g)
        else bins.set(o.material as THREE.Material, [g])
      })
      desk.dispose()
    }
    const parts = (Object.keys(mats) as (keyof typeof mats)[]).flatMap((k) => (bins.has(mats[k]) ? [[k, mergeGeometries(bins.get(mats[k])!)] as [typeof k, THREE.BufferGeometry]] : []))
    const f = { parts, screens: mergeGeometries(screens), aspect }
    this.furnished.set(n, f)
    return f
  }

  /** 头和脸的材质，同一家的 Agent 共用 */
  skin(a: Actor, grey: boolean) {
    const key = `${a.icon ?? a.name} ${grey}`, old = this.skins.get(key)
    if (old) return old
    const fade = (c: THREE.Color) => (grey ? c.lerp(GREY, 0.78) : c)
    const side = lit(new THREE.MeshPhysicalMaterial({ color: fade(new THREE.Color(a.color)), roughness: 0.34, clearcoat: 0.35, clearcoatRoughness: 0.35 }))
    const front = lit(new THREE.MeshPhysicalMaterial({ color: fade(new THREE.Color('#fff')), map: face(a, (c) => fade(side.color.set(c))), roughness: 0.3, clearcoat: 0.6, clearcoatRoughness: 0.2 }))
    const made = { side, front }
    this.skins.set(key, made)
    return made
  }

  dispose() {
    for (const f of this.floors) f.dispose()
    for (const f of this.furnished.values()) {
      for (const [, g] of f.parts) g.dispose()
      f.screens.dispose()
    }
    for (const m of this.roof.group.children) (m as THREE.Mesh).geometry.dispose()
    for (const { side, front } of this.skins.values()) {
      front.map?.dispose()
      side.dispose()
      front.dispose()
    }
    this.zone.dispose()
    this.clay.dispose()
  }
}
