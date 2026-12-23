import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { Mood } from './figure.ts'
import { garden, glazing, interior, post, rails, sofa } from './build.ts'
import { lit, STOREY, SLAB } from './lamp.ts'
import { DESK, ROOM } from './plan.ts'

export interface Palette {
  sun: string; sunPower: number; sky: string; ground: string; fill: number; env: number; shadow: number
  /** 窗外的天，从上到下 */
  high: string; low: string
  /** 屋里的灯：闲着、在干活、有人等你、单独打开时，各有多亮 */
  lamp: { idle: number; busy: number; asking: number; open: number }
  text: string
}
export const PALETTES: Record<'light' | 'dark', Palette> = {
  // 晴天的上午
  light: { sun: '#fff0d9', sunPower: 2.5, sky: '#e6f0fb', ground: '#d8cfbf', fill: 1.15, env: 0.5, shadow: 0.16, high: '#cfe1ef', low: '#f5f2ea',
    lamp: { idle: 0.12, busy: 0.6, asking: 0.75, open: 0.1 }, text: '#6d675c' },
  // 天刚黑，屋里亮着灯
  dark: { sun: '#a9b9dc', sunPower: 0.75, sky: '#8c9cc2', ground: '#5d5666', fill: 0.62, env: 0.16, shadow: 0.3, high: '#232c3c', low: '#4d4a5a',
    lamp: { idle: 0.5, busy: 1.9, asking: 2.2, open: 1.15 }, text: '#8a8377' },
}

export const shadowed = <T extends THREE.Mesh>(m: T) => ((m.castShadow = m.receiveShadow = true), m)

export function canvas(w: number, h: number) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}
export function texture(c: HTMLCanvasElement, color = true) {
  const t = new THREE.CanvasTexture(c)
  if (color) t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 8
  return t
}

/** 浅橡木地板，一条条长短错开 */
function planks() {
  const c = canvas(1024, 1024), g = c.getContext('2d')!, rows = 12, h = 1024 / rows
  for (let r = 0; r < rows; r++) {
    for (let x = -((r * 397) % 520); x < 1024; x += 520) {
      const v = Math.random()
      g.fillStyle = `hsl(${33 + v * 4} ${42 + v * 8}% ${74 + v * 7}%)`
      g.fillRect(x, r * h, 520, h)
      for (let i = 0; i < 9; i++) {
        const y = r * h + Math.random() * h
        g.strokeStyle = `rgba(150,108,66,${0.05 + Math.random() * 0.09})`
        g.lineWidth = 0.6 + Math.random() * 1.6
        g.beginPath()
        g.moveTo(x, y)
        g.bezierCurveTo(x + 170, y + (Math.random() - 0.5) * 12, x + 340, y + (Math.random() - 0.5) * 12, x + 520, y)
        g.stroke()
      }
      g.fillStyle = 'rgba(120,84,50,.22)'
      g.fillRect(x, r * h, 2, h)
    }
    g.fillStyle = 'rgba(120,84,50,.2)'
    g.fillRect(0, r * h, 1024, 2)
  }
  const t = texture(c)
  t.wrapS = t.wrapT = THREE.RepeatWrapping
  t.repeat.set(ROOM.w / 5, ROOM.d / 5)
  return t
}

/** 新的一块瓷片从多高落下来 */
const DROP = 0.9
export const TILES = 24

export const FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif'
const INK: Record<Mood, string> = { idle: '#a39e93', working: '#35373b', waiting: '#b9711a', done: '#33895a', failed: '#c0463d', offline: '#b9b5ac' }
export interface Screen { mood: Mood; name: string; line: string; steps: number }

/** 桌子前脸的屏幕，画在画布左上角 W×H 的一块里 */
export function paintScreen(g: CanvasRenderingContext2D, W: number, H: number, aspect: number, s: Screen) {
  // 画布是固定的 4:1，桌子宽窄不一，横向先压一下，贴上去字就不变形
  g.save()
  g.scale(1, H / 256)
  H = 256
  const w = H * aspect
  g.fillStyle = '#fbf9f4'
  g.fillRect(0, 0, W, H)
  g.scale(W / w, 1)
  const pad = 34, room = w - pad * 2
  const fit = (text: string, font: string) => {
    g.font = font
    if (g.measureText(text).width <= room) return text
    let n = text.length
    while (n > 1 && g.measureText(`${text.slice(0, n)}…`).width > room) n--
    return `${text.slice(0, n)}…`
  }
  g.textBaseline = 'alphabetic'
  g.fillStyle = s.mood === 'offline' ? '#b9b5ac' : '#8a867d'
  g.fillText(fit(s.name, `500 38px ${FONT}`), pad, 70)
  g.fillStyle = INK[s.mood]
  g.fillText(fit(s.line || '待命', `600 60px ${FONT}`), pad, 152)
  // 做完一步亮一格
  const cell = Math.min(30, (room + 8) / Math.max(s.steps + 1, 8))
  for (let i = 0; i < Math.max(8, s.steps + (s.mood === 'working' ? 1 : 0)); i++) {
    g.fillStyle = i < s.steps ? INK[s.mood === 'idle' ? 'done' : s.mood] : '#e3dfd5'
    g.fillRect(pad + i * cell, 196, cell - 8, 8)
  }
  g.restore()
}

/** 瓷片摞在桌上的哪个角 */
export const pile = (width: number) => new THREE.Vector3(Math.min(width * 0.36, 0.56), DESK.height + 0.005, 0.12)

/** 第 i 块瓷片摞在哪；f 是离落稳还差多少 */
export function tileAt(i: number, f = 0) {
  dummy.position.set((i >= 12 ? -0.25 : 0) + Math.sin(i * 7.7) * 0.007, 0.017 + (i % 12) * 0.034 + f * f * DROP, Math.cos(i * 4.1) * 0.007)
  dummy.rotation.set(f * 0.5, Math.sin(i * 12.9) * 0.14 + f * 1.2, 0)
  dummy.scale.setScalar(f > 1 ? 0 : 1)
  dummy.updateMatrix()
  return dummy.matrix
}

const PLATE = 0.46
/** 一张桌子：前脸挂一块牌子写着在做什么，桌上有电脑和做完一步落一块的瓷片 */
export class Desk {
  readonly group = new THREE.Group()
  private readonly paper = canvas(1024, 256)
  private readonly image = texture(this.paper)
  private readonly glow = new THREE.MeshStandardMaterial({ color: '#2a2d33', emissive: '#dfe9ff', emissiveIntensity: 0, roughness: 0.4 })
  private readonly plate = lit(new THREE.MeshStandardMaterial({ map: this.image, emissive: '#ffffff', emissiveMap: this.image, emissiveIntensity: 0.12, roughness: 0.6 }))
  private readonly tiles: THREE.InstancedMesh
  private readonly fall = new Float32Array(TILES)
  private count = 0
  private shown = ''
  private lit = 0
  readonly aspect: number
  /** 前脸那块牌子 */
  readonly front: THREE.Mesh

  constructor(id: string, width: number, mats: Materials) {
    const { group } = this, half = DESK.depth / 2
    const put = (g: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number) => {
      const mesh = shadowed(new THREE.Mesh(g, m))
      mesh.position.set(x, y, z)
      group.add(mesh)
      return mesh
    }
    put(new THREE.BoxGeometry(width, 0.05, DESK.depth), mats.top, 0, DESK.height - 0.025, 0)
    for (const s of [-1, 1]) put(new THREE.BoxGeometry(0.05, DESK.height - 0.05, DESK.depth - 0.08), mats.desk, s * (width / 2 - 0.05), (DESK.height - 0.05) / 2, 0)
    put(new THREE.BoxGeometry(width - 0.1, 0.52, 0.03), mats.desk, 0, 0.43, half - 0.08)
    this.front = put(new THREE.PlaneGeometry(width - 0.16, PLATE), this.plate, 0, 0.43, half - 0.062)
    this.front.castShadow = false
    this.aspect = (width - 0.16) / PLATE

    const lid = put(new THREE.BoxGeometry(0.46, 0.3, 0.014), mats.metal, 0, DESK.height + 0.155, 0.17)
    lid.rotation.x = 0.24
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.26), this.glow)
    screen.position.z = -0.0085
    screen.rotation.y = Math.PI
    lid.add(screen)
    put(new THREE.BoxGeometry(0.46, 0.016, 0.3), mats.metal, 0, DESK.height + 0.015, 0)

    // 椅子
    put(new THREE.CylinderGeometry(0.23, 0.21, 0.07, 28), mats.stool, 0, 0.43, DESK.seat)
    put(new THREE.CylinderGeometry(0.03, 0.03, 0.4, 12), mats.metal, 0, 0.21, DESK.seat)
    put(new THREE.CylinderGeometry(0.2, 0.22, 0.025, 24), mats.metal, 0, 0.015, DESK.seat)
    const back = put(new THREE.CylinderGeometry(0.27, 0.27, 0.34, 24, 1, true, Math.PI - 0.75, 1.5), mats.stool, 0, 0.76, DESK.seat)
    back.castShadow = false

    this.tiles = new THREE.InstancedMesh(tile, mats.tile, TILES)
    this.tiles.castShadow = this.tiles.receiveShadow = true
    this.tiles.frustumCulled = false
    this.tiles.count = 0
    this.tiles.position.copy(pile(width))
    group.add(this.tiles)
    group.traverse((o) => { o.userData.who = id })
  }

  show(s: Screen) {
    const key = `${s.mood}|${s.name}|${s.line}|${s.steps}`
    if (key === this.shown) return
    this.shown = key
    this.image.needsUpdate = true
    paintScreen(this.paper.getContext('2d')!, this.paper.width, this.paper.height, this.aspect, s)
  }

  setTiles(n: number, instant = false) {
    n = Math.min(n, TILES)
    for (let i = this.count; i < n; i++) this.fall[i] = instant ? 0 : DROP + (i - this.count) * 0.25
    this.count = this.tiles.count = n
    this.settle(0)
  }
  private settle(dt: number) {
    for (let i = 0; i < this.count; i++) {
      this.fall[i] = Math.max(0, this.fall[i]! - dt * 2.6)
      this.tiles.setMatrixAt(i, tileAt(i, this.fall[i]! / DROP))
    }
    this.tiles.instanceMatrix.needsUpdate = true
  }

  update(dt: number, on: boolean) {
    if (this.fall.some((f, i) => i < this.count && f > 0)) this.settle(dt)
    this.lit = THREE.MathUtils.damp(this.lit, on ? 1 : 0, 5, dt)
    this.glow.emissiveIntensity = this.lit * 1.3
  }

  dispose() {
    this.group.traverse((o) => { if (o instanceof THREE.Mesh && o.geometry !== tile) o.geometry.dispose() })
    this.tiles.dispose()
    this.image.dispose()
    this.glow.dispose()
    this.plate.dispose()
  }
}
const dummy = new THREE.Object3D()
export const tile = new THREE.BoxGeometry(0.21, 0.03, 0.15)

export type Materials = ReturnType<typeof makeMaterials>
function makeMaterials() {
  const std = (o: THREE.MeshStandardMaterialParameters) => lit(new THREE.MeshStandardMaterial(o))
  return {
    planks: std({ roughness: 0.55, map: planks() }),
    /** 带自己颜色的零件都用这一种 */
    paint: std({ roughness: 0.78, vertexColors: true }),
    outdoor: new THREE.MeshStandardMaterial({ roughness: 0.92, vertexColors: true }),
    glass: new THREE.MeshStandardMaterial({ color: '#dcebf2', roughness: 0.08, transparent: true, opacity: 0.16, depthWrite: false }),
    desk: std({ color: '#f4f1ea', roughness: 0.6 }),
    top: std({ color: '#d9b083', roughness: 0.5 }),
    stool: std({ color: '#7d848c', roughness: 0.75, side: THREE.DoubleSide }),
    metal: std({ color: '#c3c6ca', roughness: 0.38, metalness: 0.6 }),
    tile: std({ color: '#ffffff', roughness: 0.35 }),
  }
}

/** 一层楼的壳子：地板、墙和窗、沙发。单独打开和合在楼里用的是同一套形状 */
export class Shell {
  readonly group = new THREE.Group()
  private readonly inside: THREE.Mesh
  private readonly sofa: THREE.Mesh
  private readonly kit: RoomSet

  constructor(kit: RoomSet) {
    this.kit = kit
    const { mats } = kit, none = new THREE.BufferGeometry()
    const floor = new THREE.Mesh(kit.floor, mats.planks)
    floor.receiveShadow = true
    this.inside = shadowed(new THREE.Mesh(none, mats.paint))
    this.sofa = shadowed(new THREE.Mesh(none, mats.paint))
    this.group.add(floor, this.inside, this.sofa)
  }
  /** look 是第几种布置，people 是沙发上坐几个人 */
  dress(look: number, people: number) {
    this.inside.geometry = this.kit.interior(look)
    this.sofa.geometry = this.kit.sofa(people, look)
  }
}

/** 整栋楼共用的材质和形状 */
export class RoomSet {
  readonly mats = makeMaterials()
  readonly floor = new THREE.PlaneGeometry(ROOM.w, ROOM.d).rotateX(-Math.PI / 2)
  readonly panes = glazing()
  /** 栏杆和角上的柱子：合在楼里才有，单独打开时会挡在人前面 */
  readonly edge = mergeGeometries([rails(), post()])
  readonly garden = garden()
  private readonly made = new Map<string, THREE.BufferGeometry>()
  private once(key: string, make: () => THREE.BufferGeometry) {
    let g = this.made.get(key)
    if (!g) this.made.set(key, (g = make()))
    return g
  }
  interior(look: number) { return this.once(`room ${look}`, () => interior(look)) }
  sofa(people: number, look: number) { return this.once(`sofa ${people} ${look}`, () => sofa(people, look)) }

  dispose() {
    for (const g of [this.floor, this.panes, this.edge, this.garden, ...this.made.values()]) g.dispose()
    this.mats.planks.map?.dispose()
    for (const m of Object.values(this.mats)) m.dispose()
  }
}

/** 后墙窗户上面的群名 */
export class Title {
  readonly mesh = new THREE.Mesh(new THREE.PlaneGeometry(9, 0.6), new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }))
  private words = ''
  constructor() { this.mesh.position.set(-2.55, (STOREY - SLAB + 2.85) / 2, -ROOM.d / 2 + 0.15) }
  set(text: string) {
    if (text === this.words) return
    this.words = text
    const h = 128, w = h * 15, c = canvas(w, h), g = c.getContext('2d')!
    let size = 92
    do g.font = `600 ${size}px ${FONT}`
    while (g.measureText(text).width > w * 0.94 && (size -= 4) > 28)
    g.letterSpacing = '4px'
    g.fillStyle = '#fff'
    g.textBaseline = 'middle'
    g.fillText(text, 4, h / 2 + 4)
    this.mesh.material.map?.dispose()
    this.mesh.material.map = texture(c)
    this.mesh.material.needsUpdate = true
  }
  dispose() {
    this.mesh.geometry.dispose()
    this.mesh.material.map?.dispose()
    this.mesh.material.dispose()
  }
}
