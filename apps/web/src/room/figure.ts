import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { lit } from './lamp.ts'

/** 小人的一个姿势：各个关节的角度。每帧往目标姿势靠，切换动作时自然过渡 */
interface Pose {
  hip: number; lean: number; nod: number; turn: number; tilt: number
  armL: number; armR: number; outL: number; outR: number; elbowL: number; elbowR: number
  /** 举手时胳膊伸长一点，不然被脑袋挡住 */
  reach: number
  legL: number; legR: number; kneeL: number; kneeR: number
}
const STAND: Pose = { hip: 0.4, lean: 0, nod: 0, turn: 0, tilt: 0, armL: 0.05, armR: 0.05, outL: 0.16, outR: 0.16, elbowL: -0.2, elbowR: -0.2, reach: 1, legL: 0, legR: 0, kneeL: 0, kneeR: 0 }
const SIT: Pose = { ...STAND, hip: 0.5, armL: -0.55, armR: -0.55, outL: 0.1, outR: 0.1, elbowL: -0.85, elbowR: -0.85, legL: -1.5, legR: -1.5, kneeL: 1.5, kneeR: 1.5 }
const KEYS = Object.keys(STAND) as (keyof Pose)[]

export type Mood = 'idle' | 'working' | 'waiting' | 'done' | 'failed' | 'offline'

const HEAD = 0.6
const ceramic = (color: THREE.ColorRepresentation, roughness = 0.42) =>
  lit(new THREE.MeshPhysicalMaterial({ color, roughness, clearcoat: 0.35, clearcoatRoughness: 0.35 }))

function roundedSquare(size: number, radius: number) {
  const s = new THREE.Shape(), h = size / 2, k = h - radius
  s.absarc(k, k, radius, 0, Math.PI / 2)
  s.absarc(-k, k, radius, Math.PI / 2, Math.PI)
  s.absarc(-k, -k, radius, Math.PI, Math.PI * 1.5)
  s.absarc(k, -k, radius, Math.PI * 1.5, Math.PI * 2)
  return s
}

// 形状都一样，只做一份
const bevel = 0.035
const agentHead = new THREE.ExtrudeGeometry(roundedSquare(HEAD - bevel * 2, 0.12), { depth: 0.26, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 6, curveSegments: 14 }).translate(0, 0, -0.13)
const agentFace = new THREE.ShapeGeometry(roundedSquare(HEAD - 0.045, 0.133), 14)
{
  const p = agentFace.attributes.position!, uv = agentFace.attributes.uv!
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / (HEAD - 0.045) + 0.5, p.getY(i) / (HEAD - 0.045) + 0.5)
}
const humanHead = new THREE.SphereGeometry(0.255, 40, 28)
const humanHair = new THREE.SphereGeometry(0.272, 40, 20, 0, Math.PI * 2, 0, Math.PI * 0.52)
const eye = new THREE.SphereGeometry(0.024, 12, 10).scale(1, 1.25, 0.6)
const torso = new THREE.LatheGeometry(
  new THREE.SplineCurve([[0, 0], [0.13, 0.005], [0.19, 0.06], [0.2, 0.18], [0.175, 0.34], [0.125, 0.45], [0.06, 0.5], [0, 0.51]].map(([x, y]) => new THREE.Vector2(x, y))).getPoints(36), 36,
).scale(1, 1, 0.86)
const upperArm = new THREE.CapsuleGeometry(0.052, 0.13, 6, 14).translate(0, -0.085, 0)
const foreArm = new THREE.CapsuleGeometry(0.047, 0.14, 6, 14).translate(0, -0.085, 0)
const hand = new THREE.SphereGeometry(0.06, 16, 12).translate(0, -0.185, 0)
const thigh = new THREE.CapsuleGeometry(0.072, 0.1, 6, 14).translate(0, -0.09, 0)
const shin = new THREE.CapsuleGeometry(0.064, 0.09, 6, 14).translate(0, -0.08, 0)
const shoe = new THREE.SphereGeometry(0.082, 18, 12).scale(0.9, 0.55, 1.35).translate(0, -0.175, 0.03)

const damp = THREE.MathUtils.damp
const turnTo = (from: number, to: number, rate: number, dt: number) => from + Math.atan2(Math.sin(to - from), Math.cos(to - from)) * (1 - Math.exp(-rate * dt))

export interface Look {
  /** Agent 的头就是它的图标 */
  icon?: THREE.Texture
  /** 图标侧面的颜色；人则是衣服的颜色 */
  color: THREE.ColorRepresentation
}

export class Figure {
  readonly root = new THREE.Group()
  mood: Mood = 'idle'
  /** 在自己座位上（坐着） */
  seated = true
  /** 走完一段路后做什么 */
  private arrived?: () => void
  private path: THREE.Vector2[] = []
  private heading = 0
  private face = 0
  private pose: Pose = { ...SIT }
  private stride = 0
  private readonly phase = Math.random() * 100
  private glance = 0
  private nextGlance = 2 + Math.random() * 5
  private cheer = 0
  private lookUp = 0
  private grey = 0
  private readonly body = new THREE.Group()
  private readonly head = new THREE.Group()
  private readonly arms: THREE.Group[] = []
  private readonly elbows: THREE.Group[] = []
  private readonly legs: THREE.Group[] = []
  private readonly knees: THREE.Group[] = []
  private side?: THREE.MeshPhysicalMaterial
  private readonly tinted: { material: THREE.MeshPhysicalMaterial; color: THREE.Color }[] = []

  readonly id: string
  readonly human: boolean

  constructor(id: string, human: boolean, look: Look) {
    this.id = id
    this.human = human
    const paint = (m: THREE.MeshPhysicalMaterial) => (this.tinted.push({ material: m, color: m.color.clone() }), m)
    const suit = paint(ceramic(human ? look.color : '#e6e2db', human ? 0.62 : 0.4))
    const limb = human ? suit : paint(ceramic('#d5d0c8'))
    const skin = human ? paint(ceramic('#e4c3a6', 0.55)) : suit
    const dark = paint(ceramic(human ? HAIR[id.charCodeAt(id.length - 1) % HAIR.length]! : '#34373d', 0.6))
    const add = (parent: THREE.Object3D, g: THREE.BufferGeometry, m: THREE.Material) => {
      const mesh = new THREE.Mesh(g, m)
      mesh.castShadow = mesh.receiveShadow = true
      mesh.userData.who = id
      parent.add(mesh)
      return mesh
    }
    add(this.body, torso, suit)
    this.head.position.y = 0.5
    if (human) {
      add(this.head, humanHead, skin).position.y = 0.2
      const hair = add(this.head, humanHair, dark)
      hair.position.y = 0.21
      hair.rotation.x = -0.42
      for (const x of [-1, 1]) add(this.head, eye, dark).position.set(x * 0.085, 0.2, 0.243)
    } else {
      const side = (this.side = paint(ceramic(look.color, 0.34)))
      add(this.head, agentHead, side).position.y = 0.33
      const front = paint(lit(new THREE.MeshPhysicalMaterial({ map: look.icon ?? null, roughness: 0.3, clearcoat: 0.6, clearcoatRoughness: 0.2 })))
      const face = add(this.head, agentFace, front)
      face.position.set(0, 0.33, 0.167)
      face.castShadow = false
    }
    this.body.add(this.head)
    for (const s of [-1, 1]) {
      const shoulder = new THREE.Group(), elbow = new THREE.Group(), hip = new THREE.Group(), knee = new THREE.Group()
      shoulder.position.set(s * 0.175, 0.385, 0)
      elbow.position.y = -0.185
      add(shoulder, upperArm, limb)
      add(elbow, foreArm, limb)
      add(elbow, hand, human ? skin : dark)
      shoulder.add(elbow)
      this.body.add(shoulder)
      hip.position.set(s * 0.09, 0.03, 0)
      knee.position.y = -0.19
      add(hip, thigh, human ? dark : limb)
      add(knee, shin, human ? dark : limb)
      add(knee, shoe, dark)
      hip.add(knee)
      this.body.add(hip)
      this.arms.push(shoulder)
      this.elbows.push(elbow)
      this.legs.push(hip)
      this.knees.push(knee)
    }
    this.root.add(this.body)
  }

  /** 图标加载好后，头的侧面换成图标边缘的颜色 */
  tint(color: THREE.ColorRepresentation) {
    const t = this.tinted.find((x) => x.material === this.side)
    t?.color.set(color)
    this.grey = -1
  }

  /** 直接放到某个位置（进场时） */
  place(x: number, z: number, face: number) {
    this.root.position.set(x, 0, z)
    this.heading = this.face = face
    this.path = []
    this.arrived = undefined
  }

  walk(path: THREE.Vector2[], face: number, arrived?: () => void) {
    this.seated = false
    this.path = path
    this.face = face
    this.arrived = arrived
  }
  get walking() { return this.path.length > 0 }

  /** 收到消息，抬头看一眼 */
  notice() { this.lookUp = 1.1 }
  celebrate() { this.cheer = 1.5 }

  /** 头顶的位置，名牌和气泡挂在这里 */
  top(out: THREE.Vector3) {
    return out.set(0, this.human ? 1.03 : 1.19, 0).applyMatrix4(this.body.matrixWorld)
  }

  update(dt: number, t: number) {
    const { root } = this
    let speed = 0
    const next = this.path[0]
    if (next) {
      const dx = next.x - root.position.x, dz = next.y - root.position.z
      const left = Math.hypot(dx, dz)
      const last = this.path.length === 1
      this.heading = turnTo(this.heading, Math.atan2(dx, dz), 9, dt)
      speed = 2.5 * (last ? Math.min(1, 0.3 + left) : 1)
      const step = Math.min(left, speed * dt)
      if (left > 0.001) root.position.set(root.position.x + (dx / left) * step, 0, root.position.z + (dz / left) * step)
      if (left - step < (last ? 0.02 : 0.28)) {
        this.path.shift()
        if (!this.path.length) {
          const done = this.arrived
          this.arrived = undefined
          done?.()
        }
      }
    } else this.heading = turnTo(this.heading, this.face, 7, dt)
    root.rotation.y = this.heading

    if ((this.nextGlance -= dt) < 0) {
      this.glance = (Math.random() - 0.5) * 1.3
      this.nextGlance = 1.8 + Math.random() * 4.5
    }
    this.cheer = Math.max(0, this.cheer - dt)
    this.lookUp = Math.max(0, this.lookUp - dt)

    const target = this.aim(t + this.phase, speed, dt)
    for (const k of KEYS) this.pose[k] = damp(this.pose[k], target[k], speed ? 16 : k === 'hip' ? 8 : 9, dt)
    const p = this.pose
    this.body.position.y = p.hip
    this.body.rotation.x = p.lean
    this.head.rotation.set(p.nod, p.turn, p.tilt)
    this.arms[0]!.rotation.set(p.armL, 0, -p.outL)
    this.arms[1]!.rotation.set(p.armR, 0, p.outR)
    this.arms[1]!.scale.y = p.reach
    this.elbows[0]!.rotation.x = p.elbowL
    this.elbows[1]!.rotation.x = p.elbowR
    // 坐着时腿要抵消身体前倾
    this.legs[0]!.rotation.x = p.legL - p.lean
    this.legs[1]!.rotation.x = p.legR - p.lean
    this.knees[0]!.rotation.x = p.kneeL
    this.knees[1]!.rotation.x = p.kneeR

    // 离线的褪成灰色
    const grey = damp(Math.max(0, this.grey), this.mood === 'offline' ? 1 : 0, 3, dt)
    if (Math.abs(grey - this.grey) > 0.0005) {
      this.grey = grey
      for (const { material, color } of this.tinted) material.color.copy(color).lerp(GREY, grey * 0.78)
    }
  }

  private aim(t: number, speed: number, dt: number): Pose {
    if (speed) {
      this.stride += dt * speed * 4.3
      const s = Math.sin(this.stride)
      return { ...STAND, hip: 0.4 + Math.abs(Math.cos(this.stride)) * 0.03, lean: 0.07, tilt: s * 0.04, legL: s * 0.72, legR: -s * 0.72, kneeL: Math.max(0, -Math.cos(this.stride)) * 0.85, kneeR: Math.max(0, Math.cos(this.stride)) * 0.85, armL: -s * 0.6, armR: s * 0.6, elbowL: -0.55, elbowR: -0.55 }
    }
    const breathe = Math.sin(t * 1.7) * 0.012
    if (!this.seated) {
      if (this.mood === 'waiting') {
        // 举手等主人点头，偶尔换个重心
        const wave = Math.sin(t * 5.2) * (Math.sin(t * 0.9) > 0.1 ? 0.16 : 0.03)
        return { ...STAND, hip: 0.4 + breathe, nod: -0.1, tilt: 0.05 + Math.sin(t * 0.8) * 0.05, armR: -2.8, outR: 0.6 + wave, elbowR: -0.1, reach: 1.3 }
      }
      return { ...STAND, hip: 0.4 + breathe, turn: this.glance * 0.6 }
    }
    const sit = { ...SIT, hip: 0.5 + breathe }
    if (this.lookUp) return { ...sit, nod: -0.24, tilt: 0.09, armL: -0.5, armR: -0.5 }
    if (this.cheer) {
      const up = Math.abs(Math.sin(this.cheer * 7)) * 0.09
      return { ...sit, hip: sit.hip + up, nod: -0.15, armL: -2.7, armR: -2.7, outL: 0.72, outR: 0.72, elbowL: -0.15, elbowR: -0.15 }
    }
    switch (this.mood) {
      case 'working': {
        // 打一阵字，停下来看一眼
        const typing = Math.sin(t * 0.55) > -0.55 ? 1 : 0
        const l = Math.sin(t * 19) * 0.09 * typing, r = Math.sin(t * 23 + 1.3) * 0.09 * typing
        return { ...sit, lean: 0.09, nod: 0.17 + Math.sin(t * 2.1) * 0.02, turn: Math.sin(t * 0.7) * 0.09, armL: -0.62 + l, armR: -0.62 + r, elbowL: -0.92 - l, elbowR: -0.92 - r }
      }
      case 'failed': return { ...sit, lean: 0.1, nod: 0.42, tilt: 0.1 }
      case 'offline': return { ...sit, hip: 0.49, lean: 0.24, nod: 0.62, tilt: 0.12, armL: -0.85, armR: -0.85, outL: -0.1, outR: -0.1, elbowL: -0.75, elbowR: -0.75 }
      default: return { ...sit, nod: -0.02, turn: this.glance, tilt: this.glance * 0.08 }
    }
  }

  /** 一步到位摆成当前该有的姿势 */
  settle() {
    this.glance = 0
    this.nextGlance = 99
    this.update(20, 1.2)
    this.nextGlance = 2 + Math.random() * 5
  }

  dispose() {
    for (const { material } of this.tinted) { material.map?.dispose(); material.dispose() }
  }
}
const HAIR = ['#2f2a28', '#4a382d', '#6b4a35', '#25272b']
export const GREY = new THREE.Color('#6d7075')

/** Agent 的脸：图标画到画布上，顺便取边缘的颜色给头的侧面 */
export function face(actor: { name: string; icon?: string; color: string }, onSide: (color: string) => void) {
  const c = document.createElement('canvas')
  c.width = c.height = 256
  const g = c.getContext('2d', { willReadFrequently: true })!
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  t.anisotropy = 8
  g.fillStyle = actor.color
  g.fillRect(0, 0, 256, 256)
  if (!actor.icon) {
    g.fillStyle = '#fff'
    g.font = '600 130px -apple-system, "PingFang SC", sans-serif'
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText((actor.name.trim()[0] ?? '?').toUpperCase(), 128, 138)
    return t
  }
  const img = new Image()
  img.onload = () => {
    g.drawImage(img, 0, 0, 256, 256)
    const [r, gr, b, a] = g.getImageData(128, 6, 1, 1).data
    if (a) onSide(`rgb(${r},${gr},${b})`)
    t.needsUpdate = true
  }
  img.src = actor.icon
  return t
}


/** 远处的小人：摆好一个姿势，把二十来个零件并成一块，整栋楼几十个人也画得动 */
export interface Statue { body: THREE.BufferGeometry; head?: THREE.BufferGeometry; face?: THREE.BufferGeometry }
const statues = new Map<string, Statue>()
export function statue(id: string, human: boolean, mood: Mood, color: string): Statue {
  const key = human ? `${color} ${id.charCodeAt(id.length - 1) % HAIR.length}` : mood
  const made = statues.get(key)
  if (made) return made
  const f = new Figure(id, human, { color })
  f.mood = mood
  f.seated = human || mood !== 'waiting'
  f.settle()
  f.root.updateMatrixWorld(true)
  const out: Partial<Statue> = {}, parts: THREE.BufferGeometry[] = []
  f.root.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return
    const from = o.geometry as THREE.BufferGeometry
    const g = (from.index ? from.toNonIndexed() : from.clone()).applyMatrix4(o.matrixWorld)
    if (from === agentHead) return void (out.head = g)
    if (from === agentFace) return void (out.face = g)
    g.deleteAttribute('uv')
    const { r, g: gr, b } = (o.material as THREE.MeshPhysicalMaterial).color, n = g.attributes.position!.count
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3).map((_, i) => [r, gr, b][i % 3]!), 3))
    parts.push(g)
  })
  f.dispose()
  const done = { ...out, body: mergeGeometries(parts) }
  statues.set(key, done)
  return done
}
