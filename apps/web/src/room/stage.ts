import * as THREE from 'three'
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js'
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js'
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js'
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js'
import { face, Figure } from './figure.ts'
import { lamps, STOREY, SLAB } from './lamp.ts'
import { askingSpot, deskLayout, FRONT, ROOM, sofaLayout, type Spot2 } from './plan.ts'
import { Desk, PALETTES, RoomSet, Shell, tile, Title } from './set.ts'
import { glide, Tower, type Actor, type FloorInfo, type Scene } from './tower.ts'

/** 某个小人头顶在画面里的位置（CSS 像素） */
export interface Spot { x: number; y: number; far: number }

interface Seat { actor: Actor; at: Spot2; figure: Figure; desk?: Desk }
/** 纸飞机 */
interface Plane { mesh: THREE.Mesh; curve: THREE.QuadraticBezierCurve3; to: string; k: number; speed: number }

const HOME = { az: 0.34, pol: 1.12, dist: 0, x: 0, y: 1.05, z: 0 }
type View = typeof HOME
const FOV = 26
/** 看整栋楼用长焦，每层都是平视，下面几层不会被楼板挡住 */
const TELE = 5
/** 把主线程让出来一下，界面才能响应点击、继续动画 */
const breathe = () => new Promise<void>((done) => setTimeout(done))
const half = (fov: number) => Math.tan(THREE.MathUtils.degToRad(fov / 2))

/**
 * 用法：new Stage() → await prepare() → play(放进哪个元素)。离开时 pause()，再回来接着 play()，不用重搭。
 */
export class Stage {
  /** 每帧画完后调用，界面据此摆放名牌 */
  readonly onFrame = new Set<() => void>()
  /** 点了房间里的某个人，或者空白处 */
  onPick?: (id?: string) => void
  /** 在整栋楼里点了某一层；在一层里一直往外缩小，就不带参数，表示要回到整栋楼 */
  onFloor?: (id?: string) => void
  /** 鼠标停在哪一层上 */
  onHover?: (id?: string) => void
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 1, 200)
  private readonly composer: EffectComposer
  private readonly ao: GTAOPass
  private readonly grade: ShaderPass
  private readonly set = new RoomSet()
  /** 打开的那一层，画得最细；其他楼层在 tower 里 */
  private readonly room = new THREE.Group()
  private readonly tower = new Tower(this.set)
  private readonly shell = new Shell(this.set)
  private readonly title = new Title()
  private readonly sun = new THREE.DirectionalLight()
  /** 照着等批准的人。一直留在场景里：灯的数量一变，所有材质都要重新编译 */
  private readonly spot = new THREE.SpotLight('#ffe9c9', 0, 16, 0.3, 0.9, 1.4)
  private readonly rig = new THREE.Group()
  /** 编译用的样品，留着它们编译好的程序才不会被回收 */
  private readonly samples: { dispose(): void }[] = []
  private readonly sky = new THREE.HemisphereLight()
  private seats = new Map<string, Seat>()
  private planes: Plane[] = []
  private moods: Scene = {}
  private palette = PALETTES.dark
  private view: View = { ...HOME }
  private goal: View = { ...HOME }
  private infos: FloorInfo[] = []
  /** 打开着的那一层 */
  private active?: string
  private opening = false
  /** 打开了多少，0 是整栋楼合着，1 是完全打开 */
  private readonly open = { off: 0, speed: 0 }
  /** 刚进这一层，人和桌子直接就位，不用再走一遍 */
  private fresh = true
  private frame = 0
  /** 镜头还在路上，这之前都按满帧画 */
  private flying = 0
  private over = 1
  private home = 26
  private focused?: string
  private hands = -1e9
  private clock = 0
  private last = 0
  private raf = 0
  private skip = false
  size = { w: 1, h: 1 }
  private dim = 0
  private quality = 0
  private slow = 0
  private readonly pointers = new Map<number, { x: number; y: number }>()
  private pressed?: { x: number; y: number; moved: boolean }
  private readonly observer = new ResizeObserver(() => { if (this.resize() && this.clock) this.draw(0) })
  private readonly abort = new AbortController()

  private host?: HTMLElement
  /** 系统设了「减弱动态效果」 */
  private readonly calm: boolean

  constructor(calm: boolean) {
    this.calm = calm
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' }))
    r.shadowMap.enabled = true
    r.shadowMap.type = THREE.PCFShadowMap
    // 一帧里要画好几遍场景，影子只算一遍
    r.shadowMap.autoUpdate = false
    r.setClearColor(0, 0)
    r.domElement.className = 'room-canvas'

    const { scene, sun, spot } = this
    sun.castShadow = true
    sun.shadow.mapSize.set(2048, 2048)
    sun.shadow.radius = 5
    sun.shadow.bias = -0.0004
    sun.shadow.normalBias = 0.03
    Object.assign(sun.shadow.camera, { left: -11, right: 11, top: 11, bottom: -11, near: 1, far: 34 })
    spot.position.set(2.4, 7.6, 5)
    spot.target.position.set(0.9, 0, 1.75)
    spot.castShadow = true
    spot.shadow.mapSize.set(1024, 1024)
    spot.shadow.radius = 6
    spot.shadow.bias = -0.0005
    // 不亮的时候不用算它的影子，第一次除外
    spot.shadow.autoUpdate = false
    spot.shadow.needsUpdate = true
    this.rig.add(spot, spot.target)
    this.room.add(this.shell.group, this.title.mesh)
    scene.add(sun, sun.target, this.sky, this.tower.group, this.room, this.rig)

    this.composer = new EffectComposer(r, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }))
    this.composer.addPass(new RenderPass(scene, this.camera))
    this.ao = new GTAOPass(scene, this.camera, 1, 1)
    this.ao.updateGtaoMaterial({ radius: 0.55, distanceExponent: 1.4, thickness: 1.2, scale: 1.15, samples: 12 })
    this.ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 })
    // 玻璃、墙上的字这些半透明的东西不该产生遮蔽
    const render = this.ao.render.bind(this.ao)
    this.ao.render = (...args) => {
      const airs = [this.title.mesh, ...this.tower.airs].filter((o) => o.visible)
      for (const o of airs) o.visible = false
      render(...args)
      for (const o of airs) o.visible = true
    }
    this.composer.addPass(this.ao)
    this.grade = new ShaderPass(GRADE)
    this.composer.addPass(this.grade)

    this.listen(r.domElement)
  }

  /** 搭楼、编译着色器。一次做完界面会卡住，所以分成小段，编译交给显卡驱动在后台做 */
  async prepare(infos: FloorInfo[]) {
    const { renderer: r, scene, tower } = this
    await breathe()
    scene.environment = studio(r)
    for (const f of infos) for (const _ of tower.warm(f)) await breathe()
    for (let i = 1; i <= infos.length; i++) {
      tower.setFloors(infos.slice(0, i), -1)
      await breathe()
    }
    await this.compile()
    // 先画几帧极小的，把形状和贴图一层层传给显卡。镜头拉远，整栋楼都在画面里
    this.view = { ...HOME, dist: 160, y: tower.height / 2 }
    this.cast(tower.height + 12, tower.height / 2)
    for (const f of tower.floors) f.group.visible = false
    for (const f of [undefined, ...tower.floors]) {
      if (f) f.group.visible = true
      this.draw(0)
      await breathe()
    }
    this.view = { ...HOME }
  }

  private async compile() {
    const { renderer: r, scene, camera, ao, samples, set } = this
    this.title.set(' ')
    const target = this.composer.renderTarget1, waiting: Promise<unknown>[] = []
    // 输出到哪里也会影响编译结果，要和真正画的时候一致
    const queue = (o: THREE.Object3D, cam: THREE.Camera, lights?: THREE.Scene, to: THREE.WebGLRenderTarget | null = target) => {
      r.setRenderTarget(to)
      waiting.push(r.compileAsync(o, cam, lights as never))
      r.setRenderTarget(null)
    }
    const mesh = (m: THREE.Material) => new THREE.Mesh(tile, m)

    // 整栋楼，和打开一层后才出现的小人、桌子、纸飞机
    queue(scene, camera)
    await breathe()
    const actor: Actor = { id: '-', name: '-', human: false, color: '#888' }
    const agent = new Figure('-', false, { color: '#888', icon: face(actor, () => {}) }), human = new Figure('-', true, { color: '#888' }), desk = new Desk('-', 1, set.mats)
    samples.push(agent, human, desk)
    queue(new THREE.Group().add(agent.root, human.root, desk.group, new THREE.Mesh(dart, paper)), camera, scene)
    await breathe()

    // 影子和环境光遮蔽各有自己的一套，成批画的瓷片又是另一套
    const flat = [new THREE.MeshDepthMaterial({ side: THREE.BackSide }), new THREE.MeshDepthMaterial({ side: THREE.DoubleSide }), ao.normalMaterial]
    const all = new THREE.Group()
    for (const m of flat) {
      const one = m.clone(), many = m.clone()
      samples.push(one, many, m)
      all.add(mesh(one), new THREE.InstancedMesh(tile, many, 1))
    }
    queue(all, camera, scene)
    // 铺满全屏的那几步，形状里没有法线；这里有的话编译出来的对不上，等于白编
    const plain = new THREE.OrthographicCamera(), sheet = new THREE.PlaneGeometry().deleteAttribute('normal')
    for (const m of [ao.gtaoMaterial, ao.pdMaterial, ao.copyMaterial, ao.blendMaterial]) queue(new THREE.Mesh(sheet, m), plain)
    queue(new THREE.Mesh(sheet, this.grade.material), plain, undefined, null)
    await Promise.all(waiting)
  }

  /** 放进界面，开始画 */
  play(host: HTMLElement) {
    this.host = host
    host.prepend(this.renderer.domElement)
    this.last = 0
    this.resize()
    // 改尺寸会清空画布，接着补画一帧，不然会闪一下
    this.observer.observe(host)
    cancelAnimationFrame(this.raf)
    this.raf = requestAnimationFrame(this.tick)
  }

  /** 离开界面：停下来，画布缩到最小，几乎不占显存 */
  pause() {
    cancelAnimationFrame(this.raf)
    this.observer.disconnect()
    this.renderer.domElement.remove()
    this.host = this.pressed = undefined
    this.pointers.clear()
    this.renderer.setSize(1, 1)
    this.composer.setSize(1, 1)
  }

  /** 显卡重置过，这一个不能再用了 */
  get lost() { return this.renderer.getContext().isContextLost() }

  // ---------- 外面来的变化 ----------

  setTheme(dark: boolean) {
    const p = (this.palette = dark ? PALETTES.dark : PALETTES.light)
    this.tower.paint(p)
    this.sun.color.set(p.sun)
    this.sky.color.set(p.sky)
    this.sky.groundColor.set(p.ground)
    this.sky.intensity = p.fill
    this.scene.environmentIntensity = p.env
    this.title.mesh.material.color.set(p.text)
    lamps.tint.value.set(dark ? '#ffe6c8' : '#fff0dc')
    for (const [k, c] of [['high', p.high], ['low', p.low]] as const) (this.grade.uniforms[k]!.value as THREE.Color).setStyle(c, THREE.LinearSRGBColorSpace)
  }
  setTitle(text: string) { this.title.set(text) }

  // ---------- 整栋楼 ----------

  setFloors(infos: FloorInfo[]) {
    const first = !this.infos.length && infos.length > 0
    const had = this.tower.index(this.active) >= 0
    this.infos = infos
    const i = infos.findIndex((f) => f.id === this.active)
    this.tower.setFloors(infos, had ? i : -1)
    if (i >= 0 && !had) this.land(i)
    this.aim()
    if (!first) return
    this.view = this.overview()
    if (this.calm) return void (this.view = { ...this.goal })
    if (this.active) return
    this.tower.build()
    this.view = { ...this.view, az: -0.55, dist: this.view.dist * 1.3 }
    this.keepUp(3200)
  }
  /** 从整栋楼进到第 i 层：坐标原点挪到这一层的地面，镜头跟着挪，画面不动 */
  private land(i: number) {
    const dy = -i * STOREY - this.tower.base
    this.tower.base += dy
    this.view.y += dy
  }

  /** 打开一层。已经在另一层时，那一层移走，这一层移过来 */
  enter(id: string) {
    this.opening = true
    this.focused = undefined
    if (this.active !== id) {
      const was = this.tower.index(this.active)
      for (const s of this.seats.values()) this.remove(s)
      this.seats.clear()
      for (const p of this.planes) this.room.remove(p.mesh)
      this.planes = []
      this.moods = {}
      this.fresh = true
      this.dim = 0
      this.active = id
      const i = this.tower.index(id)
      if (i >= 0 && was >= 0) this.tower.setFloors(this.infos, i)
      else if (i >= 0) this.land(i)
    }
    this.hover()
    this.keepUp(2600)
    this.aim()
  }
  /** 合上这一层，回到整栋楼 */
  leave() {
    if (!this.opening) return
    this.opening = false
    this.focused = undefined
    this.keepUp(2600)
    this.aim()
  }
  hover(id?: string) {
    for (const f of this.tower.floors) f.hover = f.info.id === id
  }
  private keepUp(ms: number) { this.flying = Math.max(this.flying, performance.now() + ms) }

  /** 某一层左边沿在画面里的位置，楼层牌子挂在这里 */
  floorSpot(id: string): Spot | undefined {
    const f = this.tower.floors[this.tower.index(id)]
    if (!f || this.open.off > 0.3 || !f.group.visible) return
    const { camera, size } = this
    point.setFromMatrixColumn(camera.matrixWorld, 0).multiplyScalar(-9)
    point.y = f.group.position.y + STOREY / 2 - SLAB
    const far = point.distanceTo(camera.position)
    point.project(camera)
    return { x: (point.x * 0.5 + 0.5) * size.w, y: (0.5 - point.y * 0.5) * size.h, far }
  }

  /** 整栋楼的视角：平着看，几层都看得见里面。楼太高时先看下面几层，上面的滑动看 */
  private overview(): View {
    const { w, h } = this.size, tan = Math.tan(THREE.MathUtils.degToRad(FOV / 2)), n = this.tower.floors.length
    const fit = THREE.MathUtils.clamp(Math.floor(h / 92), 2, Math.max(2, n))
    const dist = Math.max((fit * STOREY + 6) / 2 / tan, 9.6 / (tan * (w / h)))
    const v = { az: FRONT, pol: 1.37, dist, x: 0, y: this.tower.base, z: 0 }
    v.y = this.level(v.y, dist)
    return v
  }
  /** 镜头能上下移动的范围 */
  private level(y: number, dist: number) {
    const seen = dist * half(FOV) - 0.4
    const low = this.tower.base - 1.6 + seen, high = this.tower.base + this.tower.height + 2.6 - seen
    return low < high ? THREE.MathUtils.clamp(y, low, high) : this.tower.base + (this.tower.height + 1) / 2
  }

  /** 谁坐在哪。Agent 坐自己的桌子，人坐左边的沙发 */
  setCast(agents: Actor[], humans: Actor[]) {
    const desks = deskLayout(agents.length), sofa = sofaLayout(humans.length)
    const next = new Map<string, Seat>()
    const put = (actor: Actor, p: Spot2, w?: number) => {
      const old = this.seats.get(actor.id)
      const same = old && old.at.x === p.x && old.at.z === p.z && old.actor.name === actor.name && old.actor.icon === actor.icon && !!old.desk === !!w
      if (same) return void next.set(actor.id, old)
      if (old) this.remove(old)
      const figure: Figure = new Figure(actor.id, actor.human, { color: actor.color, icon: actor.human ? undefined : face(actor, (c) => figure.tint(c)) })
      figure.place(p.x, p.z, p.turn)
      const desk = w ? new Desk(actor.id, w, this.set.mats) : undefined
      this.room.add(figure.root)
      if (desk) this.room.add(desk.group)
      next.set(actor.id, { actor, at: p, figure, desk })
    }
    agents.forEach((a, i) => {
      put(a, desks.seat(i), desks.width)
      const d = desks.desk(i)
      next.get(a.id)!.desk!.group.position.set(d.x, 0, d.z)
    })
    humans.forEach((h, i) => put(h, sofa.seat(i)))
    for (const [id, s] of this.seats) if (!next.has(id)) this.remove(s)
    this.seats = next
    this.shell.dress(this.tower.look(this.active!), humans.length)
    this.apply(true)
  }

  setScene(scene: Scene) {
    this.moods = scene
    this.apply(this.fresh)
    this.fresh = false
  }

  private apply(instant: boolean) {
    for (const s of this.seats.values()) {
      const now = this.moods[s.actor.id]
      if (!now || !s.desk) continue
      const { figure, desk } = s
      const before = figure.mood
      figure.mood = now.mood
      desk.show(now)
      desk.setTiles(now.steps, instant)
      if (now.mood === 'done' && before !== 'done' && !instant) figure.celebrate()
    }
    this.callUp()
  }

  /** 等主人决定的站到中间的光里，决定完了回座位 */
  private callUp() {
    const asking = [...this.seats.values()].filter((s) => s.desk && s.figure.mood === 'waiting')
    for (const s of this.seats.values()) {
      if (!s.desk) continue
      const i = asking.indexOf(s)
      const { figure, at } = s, aisle = this.aisle()
      // 从椅子旁边的过道绕到桌子前面
      const beside = new THREE.Vector2(at.x + aisle, at.z - 0.1), before = new THREE.Vector2(at.x + aisle, at.z + 1.7)
      if (i >= 0) {
        // 站成一排，都朝着镜头这边
        const spot = askingSpot(i, asking.length), to = new THREE.Vector2(spot.x, spot.z)
        if (this.fresh) {
          figure.place(spot.x, spot.z, spot.turn)
          figure.seated = false
        } else if (figure.seated) figure.walk([beside, before, to], spot.turn)
        else if (figure.root.position.distanceTo(new THREE.Vector3(spot.x, 0, spot.z)) > 0.05) figure.walk([to], spot.turn)
      } else if (!figure.seated && !this.returning.has(figure)) {
        this.returning.add(figure)
        figure.walk([before, beside, new THREE.Vector2(at.x, at.z)], at.turn, () => {
          figure.seated = true
          this.returning.delete(figure)
        })
      }
      if (i >= 0) this.returning.delete(figure)
      if (this.fresh) figure.settle()
    }
  }
  private readonly returning = new Set<Figure>()
  /** 桌子之间的过道，离椅子多远 */
  private aisle() { return deskLayout([...this.seats.values()].filter((s) => s.desk).length).gap / 2 }

  /** 一条消息从一个人飞到另一些人那里 */
  send(from: string, to: string[]) {
    const a = this.seats.get(from)
    if (!a || this.calm || document.hidden || !this.settled) return
    for (const id of to.slice(0, 8)) {
      const b = this.seats.get(id)
      if (!b || b === a) continue
      const start = a.figure.top(new THREE.Vector3()).add(new THREE.Vector3(0, -0.2, 0))
      const end = b.figure.top(new THREE.Vector3()).add(new THREE.Vector3(0, -0.35, 0))
      const far = start.distanceTo(end)
      const mid = start.clone().lerp(end, 0.5).add(new THREE.Vector3((Math.random() - 0.5) * 1.6, 1 + far * 0.2, 0))
      const mesh = new THREE.Mesh(dart, paper)
      mesh.castShadow = true
      mesh.visible = false
      this.room.add(mesh)
      this.planes.push({ mesh, curve: new THREE.QuadraticBezierCurve3(start, mid, end), to: id, k: -this.planes.length * 0.07, speed: 6.4 / far })
    }
  }

  /** 镜头推到某个人面前；不传就回到全景 */
  focus(id?: string) {
    if (id === this.focused) return
    this.focused = id
    this.hands = -1e9
    this.keepUp(1800)
    this.aim()
  }
  /** 全景。竖屏上从更高处往下看，才撑得满画面 */
  private wide(): View {
    const tall = this.size.w < this.size.h * 0.8
    return { ...HOME, dist: this.home, ...(tall ? { pol: 0.98, az: 0.62 } : {}) }
  }
  private aim() {
    if (!this.opening) return void (this.goal = this.overview())
    const s = this.focused ? this.seats.get(this.focused) : undefined
    if (!s) return void (this.goal = this.wide())
    const near = this.home * (this.size.w < 640 ? 0.5 : 0.52)
    if (s.desk && s.figure.mood === 'waiting') this.goal = { az: 0.3, pol: 1.22, dist: near * 1.3, x: this.size.w < 640 ? 0.9 : 2.5, y: 1.1, z: 0.3 }
    else this.goal = { az: s.desk ? 0.24 : 0.75, pol: 1.22, dist: near * 0.9, x: s.at.x + (s.desk ? 0.5 : 0.8), y: 0.9, z: s.at.z + 0.6 }
  }

  spotOf(id: string): Spot | undefined {
    const s = this.seats.get(id)
    if (!s || !this.settled) return
    const v = s.figure.top(point)
    const far = v.distanceTo(this.camera.position)
    v.project(this.camera)
    return { x: (v.x * 0.5 + 0.5) * this.size.w, y: (0.5 - v.y * 0.5) * this.size.h, far }
  }

  /** 这一层已经完全打开、停稳 */
  private get settled() { return this.opening && this.open.off > 0.9 && Math.abs(this.room.position.y) < 0.15 }

  // ---------- 每一帧 ----------

  private readonly tick = (ms: number) => {
    this.raf = requestAnimationFrame(this.tick)
    // 没人动的时候减半帧率，省电
    const busy = ms < this.flying || this.planes.length || ms - this.hands < 1500 || [...this.seats.values()].some((s) => s.figure.walking)
    if (!busy && (this.skip = !this.skip)) return
    const gap = this.last ? ms - this.last : 16
    this.last = ms
    const dt = Math.min(gap / 1000, 0.05)
    this.pace(gap, !!busy)
    this.clock += dt
    const t = this.clock

    const { tower, open } = this
    const go = this.opening && t > 0.45 && !tower.building
    if (this.calm) open.off = go ? 1 : 0
    else glide(open, go ? 1 : 0, 0.42, dt)
    if (!this.opening && open.off < 0.004 && this.active) {
      // 合好了，这一层换回缩略的样子
      for (const s of this.seats.values()) this.remove(s)
      this.seats.clear()
      this.active = undefined
      open.off = open.speed = 0
    }
    const o = THREE.MathUtils.clamp(open.off, 0, 1), i = tower.index(this.active)
    const moving = tower.update(dt, t, i, go || o > 0.5 ? 1 : 0, o, this.calm)
    if (moving) this.keepUp(200)
    this.room.visible = i >= 0
    if (i >= 0) this.rig.position.y = this.room.position.y = tower.base + i * STOREY + tower.floors[i]!.off
    if (i >= 0) {
      for (const s of this.seats.values()) {
        s.desk?.update(dt, s.figure.seated && s.figure.mood !== 'offline' && s.figure.mood !== 'idle')
        s.figure.update(dt, t)
      }
      this.fly(dt)
    }

    // 有人在等：屋里别处稍微暗一点，它身上打一盏灯
    const asking = [...this.seats.values()].some((s) => s.desk && s.figure.mood === 'waiting')
    this.dim = THREE.MathUtils.damp(this.dim, asking ? 1 : 0, 2.2, dt)
    const p = this.palette, mix = (closed: number, opened: number) => THREE.MathUtils.lerp(closed, opened, o)
    this.sun.intensity = p.sunPower * (1 - this.dim * o * 0.22)
    this.sky.intensity = p.fill * (1 - this.dim * o * 0.12)
    this.scene.environmentIntensity = p.env
    this.spot.intensity = 95 * this.dim * o
    this.spot.shadow.autoUpdate = this.spot.intensity > 0.01
    this.title.mesh.material.opacity = 0.9 * o
    this.grade.uniforms.tilt!.value = o * 0.25
    this.cast(mix(tower.height * 0.4 + 10, i === 0 ? 14 : 10.5), mix(tower.base + tower.height / 2, 0))
    const { view, goal } = this
    // 起步慢一点，像真的有台摄影机在动
    const since = Math.max(0, 1 - (this.flying - ms) / 2600)
    const rate = this.pressed ? 14 : ms < this.flying ? 1.4 + Math.min(1, since * 3) * 2.2 : 3.2
    const sway = this.calm || this.focused ? 0 : Math.sin(t * 0.13) * 0.035
    for (const key of Object.keys(view) as (keyof View)[]) view[key] = this.calm && ms < this.flying ? goal[key] : THREE.MathUtils.damp(view[key], goal[key] + (key === 'az' ? sway : 0), rate, dt)
    this.draw(dt)
  }

  /** 太阳的影子要罩住整栋楼，打开一层时只罩这一层，影子更细 */
  private cast(half: number, y: number) {
    const { sun } = this, c = sun.shadow.camera
    sun.target.position.y = y
    sun.position.set(6.5, 8.5, 9).normalize().multiplyScalar(half * 1.4 + 2)
    sun.position.y += y
    if (Math.abs(c.right - half) < 0.01) return
    Object.assign(c, { left: -half, right: half, top: half, bottom: -half, near: 0.5, far: half * 2.9 + 6 })
    c.updateProjectionMatrix()
  }

  private draw(dt: number) {
    const { view, camera } = this
    // 换焦距时镜头跟着前后移，画面里的大小不变
    camera.fov = THREE.MathUtils.lerp(TELE, FOV, THREE.MathUtils.clamp(this.open.off, 0, 1))
    const dist = (view.dist * half(FOV)) / half(camera.fov), flat = Math.sin(view.pol) * dist
    camera.position.set(view.x + Math.sin(view.az) * flat, view.y + Math.cos(view.pol) * dist, view.z + Math.cos(view.az) * flat)
    camera.lookAt(view.x, view.y, view.z)
    camera.near = Math.max(0.5, dist - 40, dist * 0.2)
    camera.far = dist + 70
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    this.renderer.shadowMap.needsUpdate = true
    this.composer.render(dt)
    for (const f of this.onFrame) f()
  }

  private fly(dt: number) {
    this.planes = this.planes.filter((p) => {
      p.k += dt * p.speed
      p.mesh.visible = p.k > 0
      if (p.k >= 1) {
        this.room.remove(p.mesh)
        this.seats.get(p.to)?.figure.notice()
        return false
      }
      if (p.k > 0) {
        const k = THREE.MathUtils.smootherstep(p.k, -0.1, 1.05)
        p.curve.getPoint(k, p.mesh.position)
        p.mesh.lookAt(p.curve.getPoint(Math.min(1, k + 0.02), point))
        p.mesh.rotateZ(Math.sin(p.k * 9) * 0.22)
        p.mesh.scale.setScalar(Math.min(1, p.k * 8, (1 - p.k) * 8))
      }
      return true
    })
  }

  /** 画得慢就降一档画质，保证不拖累正在干活的电脑 */
  private pace(gap: number, busy: boolean) {
    if (!busy || gap > 250 || this.clock < 1) return
    this.slow = this.slow * 0.96 + gap * 0.04
    if (this.slow > 27 && this.quality < 2) {
      this.quality++
      this.slow = 16
      this.ao.enabled = this.quality < 2
      this.resize()
    }
  }

  private resize() {
    const w = this.host?.clientWidth, h = this.host?.clientHeight
    if (!w || !h) return false
    this.size = { w, h }
    const ratio = Math.min(devicePixelRatio, [2, 1.5, 1][this.quality]!)
    this.renderer.setPixelRatio(ratio)
    this.renderer.setSize(w, h)
    this.composer.setPixelRatio(ratio)
    this.composer.setSize(w, h)
    this.camera.aspect = w / h
    ;(this.grade.uniforms.px!.value as THREE.Vector2).set(1 / w, 1 / h)
    // 整个房间都放得下
    const tan = Math.tan(THREE.MathUtils.degToRad(FOV / 2))
    this.home = w < h * 0.8 ? 7.7 / (tan * (w / h)) : Math.max(9.6 / (tan * (w / h)), 5.7 / tan)
    this.aim()
    return true
  }

  // ---------- 手势：拖动旋转、滚轮和双指缩放、点选 ----------

  private listen(el: HTMLCanvasElement) {
    const { signal } = this.abort
    const spread = () => {
      const [a, b] = [...this.pointers.values()]
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0
    }
    const zoom = (k: number) => {
      const { goal } = this, want = goal.dist * k
      this.hands = performance.now()
      if (!this.opening) {
        const all = this.overview().dist
        goal.dist = THREE.MathUtils.clamp(want, all * 0.45, all * 1.15)
        goal.y = this.level(goal.y, goal.dist)
        return
      }
      goal.dist = THREE.MathUtils.clamp(want, this.home * 0.3, this.home * 1.25)
      // 已经缩到头还在往外缩，就是想看整栋楼
      this.over = want > this.home * 1.25 ? this.over * k : 1
      if (this.over < 1.5) return
      this.over = 1
      this.onFloor?.()
    }
    const climb = (px: number) => {
      const { goal } = this, before = goal.y
      goal.y = this.level(goal.y + px * (goal.dist * 2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2))) / this.size.h, goal.dist)
      this.hands = performance.now()
      return goal.y !== before
    }
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId)
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      this.pressed = { x: e.clientX, y: e.clientY, moved: this.pointers.size > 1 }
    }, { signal })
    el.addEventListener('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId)
      if (!p) {
        const over = e.pointerType === 'mouse' ? this.hit(e) : undefined
        if (!this.opening) this.onHover?.(over)
        return void (el.style.cursor = over ? 'pointer' : 'grab')
      }
      const before = spread(), dx = e.clientX - p.x, dy = e.clientY - p.y
      Object.assign(p, { x: e.clientX, y: e.clientY })
      if (this.pressed && Math.hypot(e.clientX - this.pressed.x, e.clientY - this.pressed.y) > 5) this.pressed.moved = true
      if (!this.pressed?.moved) return
      el.style.cursor = 'grabbing'
      this.hands = performance.now()
      if (this.pointers.size > 1) return zoom(before / (spread() || before || 1))
      this.goal.az = THREE.MathUtils.clamp(this.goal.az - dx * 0.0055, -1.35, 1.35)
      if (this.opening) this.goal.pol = THREE.MathUtils.clamp(this.goal.pol - dy * 0.0045, 0.12, 1.42)
      else climb(dy)
    }, { signal })
    const up = (e: PointerEvent) => {
      if (!this.pointers.delete(e.pointerId)) return
      if (e.type === 'pointerup' && this.pressed && !this.pressed.moved) {
        const id = this.hit(e)
        if (this.opening) this.onPick?.(id)
        else if (id) this.onFloor?.(id)
      }
      if (!this.pointers.size) this.pressed = undefined
    }
    el.addEventListener('pointerup', up, { signal })
    el.addEventListener('pointercancel', up, { signal })
    el.addEventListener('pointerleave', () => this.onHover?.(), { signal })
    el.addEventListener('wheel', (e) => {
      e.preventDefault()
      // 整栋楼太高、一屏放不下时，滚轮是上下走
      if (!this.opening && !e.ctrlKey && climb(-THREE.MathUtils.clamp(e.deltaY, -80, 80))) return
      if (!this.opening && !e.ctrlKey && this.goal.dist <= this.overview().dist && this.tall) return
      zoom(Math.exp(THREE.MathUtils.clamp(e.deltaY, -60, 60) * (e.ctrlKey ? 0.012 : 0.0035)))
    }, { signal, passive: false })
  }

  /** 整栋楼比一屏高 */
  private get tall() { return this.level(1e6, this.goal.dist) > this.level(-1e6, this.goal.dist) }

  private hit(e: PointerEvent): string | undefined {
    const box = this.renderer.domElement.getBoundingClientRect()
    ray.setFromCamera(new THREE.Vector2(((e.clientX - box.left) / box.width) * 2 - 1, 1 - ((e.clientY - box.top) / box.height) * 2), this.camera)
    if (!this.opening) return ray.intersectObjects(this.tower.floors.map((f) => f.zone))[0]?.object.userData.floor as string | undefined
    const things = [...this.seats.values()].flatMap((s) => (s.desk ? [s.figure.root, s.desk.group] : [s.figure.root]))
    return ray.intersectObjects(things)[0]?.object.userData.who as string | undefined
  }

  private remove(s: Seat) {
    this.room.remove(s.figure.root)
    this.returning.delete(s.figure)
    s.figure.dispose()
    if (s.desk) {
      this.room.remove(s.desk.group)
      s.desk.dispose()
    }
  }

  dispose() {
    cancelAnimationFrame(this.raf)
    this.abort.abort()
    this.observer.disconnect()
    for (const s of this.seats.values()) this.remove(s)
    this.tower.dispose()
    this.set.dispose()
    this.scene.environment?.dispose()
    for (const s of this.samples) s.dispose()
    this.title.dispose()
    this.ao.dispose()
    this.grade.dispose()
    this.composer.dispose()
    this.renderer.dispose()
    this.renderer.forceContextLoss()
    this.renderer.domElement.remove()
  }
}

const point = new THREE.Vector3()
const ray = new THREE.Raycaster()
const paper = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.75, side: THREE.DoubleSide, emissive: '#ffffff', emissiveIntensity: 0.12 })
/** 折好的纸飞机，机头朝 +Z */
const dart = (() => {
  const nose = [0, 0, 0.27], tail = -0.2
  const tri = [
    nose, [0.17, 0.045, tail], [0.022, 0.03, tail], nose, [-0.022, 0.03, tail], [-0.17, 0.045, tail],
    nose, [0.022, 0.03, tail], [0, -0.075, tail], nose, [0, -0.075, tail], [-0.022, 0.03, tail],
  ].flat()
  const g = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(tri, 3))
  g.computeVertexNormals()
  return g
})()

/** 影棚的几块柔光板，只用来产生瓷面和金属上的反光 */
function studio(renderer: THREE.WebGLRenderer) {
  const s = new THREE.Scene(), made: { dispose(): void }[] = []
  const panel = (w: number, h: number, power: number, x: number, y: number, z: number) => {
    const g = new THREE.PlaneGeometry(w, h), m = new THREE.MeshBasicMaterial({ color: new THREE.Color(power, power, power), side: THREE.DoubleSide })
    const mesh = new THREE.Mesh(g, m)
    mesh.position.set(x, y, z)
    mesh.lookAt(0, 0, 0)
    s.add(mesh)
    made.push(g, m)
  }
  s.background = new THREE.Color(0.42, 0.42, 0.44)
  panel(9, 9, 5, 0, 10, 0)
  panel(4, 9, 7, -11, 4, 3)
  panel(3, 7, 3, 11, 3, 5)
  panel(12, 2, 2.4, 0, 5, 12)
  const gen = new THREE.PMREMGenerator(renderer)
  const { texture } = gen.fromScene(s, 0.03)
  gen.dispose()
  for (const d of made) d.dispose()
  return texture
}

/** 收尾：移轴虚化（微缩模型的感觉）、色调映射，再叠到界面本来的底色上，边缘和周围无缝 */
const GRADE = {
  uniforms: { tDiffuse: { value: null }, px: { value: new THREE.Vector2(1, 1) }, high: { value: new THREE.Color() }, low: { value: new THREE.Color() }, tilt: { value: 1 } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse; uniform vec2 px; uniform vec3 high; uniform vec3 low; uniform float tilt; varying vec2 vUv;
    vec3 neutral(vec3 c) {
      float x = min(c.r, min(c.g, c.b)), o = x < .08 ? x - 6.25 * x * x : .04;
      c -= o;
      float p = max(c.r, max(c.g, c.b));
      if (p < .76) return c;
      float n = 1. - .0576 / (p + .24 - .76);
      return mix(c * n / p, vec3(n), 1. - 1. / (.15 * (p - n) + 1.));
    }
    void main() {
      float away = smoothstep(.24, .6, abs(vUv.y - .47)) * tilt;
      vec4 sum = texture2D(tDiffuse, vUv);
      if (away > 0.) {
        float w = 1.;
        for (float i = 1.; i < 22.; i++) {
          float a = i * 2.39996, r = sqrt(i / 21.) * away * 4.2;
          sum += texture2D(tDiffuse, vUv + vec2(cos(a), sin(a)) * r * px);
          w++;
        }
        sum /= w;
      }
      vec3 c = neutral(max(sum.rgb, 0.));
      c = mix(c * 12.92, 1.055 * pow(max(c, vec3(0.)), vec3(1. / 2.4)) - .055, step(.0031308, c));
      // 背后是天
      vec3 room = mix(low, high, smoothstep(.12, 1., vUv.y));
      float a = clamp(sum.a, 0., 1.);
      float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - .5;
      gl_FragColor = vec4(room * (1. - a) + c + grain / 255., 1.);
    }`,
}
