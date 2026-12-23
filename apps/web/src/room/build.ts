import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { SLAB, STOREY } from './lamp.ts'
import { ROOM, sofaLayout, SOFA } from './plan.ts'

/** 搭模型用的一支画笔：每个零件带自己的颜色，最后并成一块，一层楼只要画一次 */
class Kit {
  private readonly parts: THREE.BufferGeometry[] = []
  add(g: THREE.BufferGeometry, color: string, x = 0, y = 0, z = 0, turn = 0) {
    const flat = g.index ? g.toNonIndexed() : g
    flat.deleteAttribute('uv')
    if (turn) flat.rotateY(turn)
    flat.translate(x, y, z)
    const { r, g: gr, b } = new THREE.Color(color), n = flat.attributes.position!.count, c = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) c.set([r, gr, b], i * 3)
    flat.setAttribute('color', new THREE.BufferAttribute(c, 3))
    this.parts.push(flat)
    return this
  }
  /** 圆角方块，x、z 是中心，y 是底面 */
  box(color: string, w: number, h: number, d: number, x: number, y: number, z: number, turn = 0, r = 0.03) {
    const g = r ? new RoundedBoxGeometry(w, h, d, 2, Math.min(r, w / 2.01, h / 2.01, d / 2.01)) : new THREE.BoxGeometry(w, h, d)
    return this.add(g, color, x, y + h / 2, z, turn)
  }
  rod(color: string, top: number, bottom: number, h: number, x: number, y: number, z: number, sides = 24) {
    return this.add(new THREE.CylinderGeometry(top, bottom, h, sides), color, x, y + h / 2, z)
  }
  merge() {
    const g = mergeGeometries(this.parts)
    for (const p of this.parts) p.dispose()
    return g
  }
}

/** 每层一种主题色，都压得比较柔：wall 是左边那面墙，rug 是地毯，soft 是沙发 */
export const THEMES = [
  { wall: '#a9bda4', rug: '#d5dfcf', soft: '#7f9a7c' },
  { wall: '#dba88c', rug: '#f0d8ca', soft: '#c07f60' },
  { wall: '#a5bfd0', rug: '#d6e3ea', soft: '#6f93ab' },
  { wall: '#e3c582', rug: '#f3e6c6', soft: '#c79f4c' },
  { wall: '#bfb6d0', rug: '#e2dded', soft: '#8f83aa' },
  { wall: '#8fb5b0', rug: '#cde0dd', soft: '#5f8f8a' },
  { wall: '#dcb3b0', rug: '#f1dddb', soft: '#b77c79' },
  { wall: '#cdbd9f', rug: '#e9e0cf', soft: '#a08a63' },
]
const WHITE = '#f6f4ef', OAK = '#d3a979', DARK = '#4b4f55', LEAF = ['#6f9a63', '#83ad72', '#5c8857']
const BOOKS = ['#c96f55', '#e0b257', '#6f93ab', '#7f9a7c', '#e9e2d4', '#50607a', '#c9a28e']

/** 总是一样的随机数，每次搭出来的楼都一样 */
function dice(seed: number) {
  let s = seed * 7919 + 13
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646
}

function plant(k: Kit, x: number, z: number, h: number, seed: number, y = 0) {
  const roll = dice(seed), pot = 0.17 + h * 0.07
  k.rod(seed % 2 ? '#efebe3' : '#c98d6c', pot, pot * 0.76, pot * 1.7, x, y, z)
  k.rod('#5b4a3c', pot * 0.9, pot * 0.9, 0.02, x, y + pot * 1.7 - 0.03, z)
  const n = 13
  for (let i = 0; i < n; i++) {
    const len = h * (0.5 + roll() * 0.32), leaf = new THREE.SphereGeometry(1, 10, 6).scale(0.085 + h * 0.04, len / 2, 0.018).translate(0, len / 2, 0)
    // 叶子往外垂
    const p = leaf.attributes.position!
    for (let v = 0; v < p.count; v++) p.setZ(v, p.getZ(v) + (p.getY(v) / len) ** 2 * len * 0.42)
    leaf.computeVertexNormals()
    leaf.rotateX(0.12 + (i / n) * 0.62)
    k.add(leaf, LEAF[i % 3]!, x, y + pot * 1.6, z, i * 2.4 + roll())
  }
}

export function tree(k: Kit, x: number, z: number, h: number, seed: number, y = 0) {
  const roll = dice(seed)
  k.rod('#94765a', 0.07 + h * 0.012, 0.1 + h * 0.02, h * 0.55, x, y, z, 10)
  const blobs: [number, number, number, number][] = [[0, 0.66, 0, 0.25], [0.15, 0.54, 0.08, 0.17], [-0.14, 0.58, -0.06, 0.18], [0.03, 0.83, 0.02, 0.17]]
  blobs.forEach(([bx, by, bz, r], i) => {
    const g = new THREE.IcosahedronGeometry(1, 4).scale(r * h * (0.95 + roll() * 0.15), r * h * 0.92, r * h)
    k.add(g, ['#8fb67c', '#7ba76b', '#9bc088', '#86b074'][(i + seed) % 4]!, x + bx * h, y + by * h, z + bz * h, roll() * 6)
  })
}

const H = STOREY - SLAB, { w: W, d: D } = ROOM
export const WINDOWS = { from: -7.1, step: 2.5, count: 5, w: 2.12, sill: 0.85, top: 2.85 }

/** 一层楼不会变的部分：楼板、两面墙、大窗、地毯和一角摆设 */
export function interior(i: number) {
  const k = new Kit(), t = THEMES[i % THEMES.length]!, { from, step, count, w, sill, top } = WINDOWS
  // 薄薄的白楼板，左右和前面各挑出一点
  k.box(WHITE, W + 0.36, SLAB - 0.02, D + 0.36, 0, -SLAB, 0, 0, 0.05)

  const wall = new THREE.Shape([new THREE.Vector2(-W / 2, 0), new THREE.Vector2(W / 2, 0), new THREE.Vector2(W / 2, H), new THREE.Vector2(-W / 2, H)])
  for (let n = 0; n < count; n++) {
    const x = from + n * step
    wall.holes.push(new THREE.Path([new THREE.Vector2(x, sill), new THREE.Vector2(x, top), new THREE.Vector2(x + w, top), new THREE.Vector2(x + w, sill)]))
    k.box(OAK, w + 0.12, 0.05, 0.3, x + w / 2, sill - 0.04, -D / 2 + 0.12, 0, 0.015)
    k.box('#ffffff', 0.05, top - sill, 0.07, x + w / 2, sill, -D / 2 + 0.05, 0, 0)
  }
  k.add(new THREE.ExtrudeGeometry(wall, { depth: 0.14, bevelEnabled: false }), WHITE, 0, 0, -D / 2)
  k.box(t.wall, 0.14, H, D, -W / 2 + 0.07, 0, 0, 0, 0)
  // 墙上两幅画
  for (const [z, pw, ph, c] of [[-1.5, 1.1, 1.35, t.soft], [0.25, 1.5, 1.05, t.rug], [1.95, 0.9, 1.15, WHITE]] as const) {
    k.box('#ffffff', 0.05, ph, pw, -W / 2 + 0.17, 1.55, z, 0, 0.01)
    k.box(c, 0.02, ph - 0.22, pw - 0.22, -W / 2 + 0.2, 1.66, z, 0, 0)
  }
  const rug = (color: string, rw: number, rd: number, x: number, z: number, y = 0.012) => k.box(color, rw, 0.02, rd, x, y - 0.01, z, 0, 0.01)
  rug(t.rug, 3.1, 6.1, -5.65, 0.3)
  k.add(new THREE.CylinderGeometry(0.46, 0.46, 0.045, 36), OAK, -5.05, 0.42, 0.3)
  k.rod(DARK, 0.035, 0.035, 0.4, -5.05, 0, 0.3, 12).rod(DARK, 0.24, 0.26, 0.025, -5.05, 0, 0.3)
  k.box(BOOKS[i % 7]!, 0.3, 0.035, 0.22, -5.1, 0.445, 0.42, 0.4, 0.008).rod('#ffffff', 0.05, 0.04, 0.085, -4.88, 0.445, 0.12, 16)

  // 前面留出来的空地铺一块圆毯，等你点头的人就站在这儿
  k.add(new THREE.CylinderGeometry(1.75, 1.75, 0.02, 64), t.rug, 0.9, 0.012, 2.0)
  corners[i % corners.length]!(k, t, dice(i + 3))
  plant(k, -7.35, -3.2, 1.5, i * 3 + 1)
  plant(k, i % 2 ? 7.3 : 5.45, i % 2 ? 3.1 : -3.25, 1.15 + (i % 3) * 0.2, i * 3 + 2)
  plant(k, -7.3, 3.35, 0.75, i * 3 + 4)
  return k.merge()
}

/** 右边那一角，每层不一样 */
const corners: ((k: Kit, t: (typeof THEMES)[number], roll: () => number) => void)[] = [
  // 书架
  (k, _t, roll) => {
    const x = 6.75, z = -D / 2 + 0.36, w = 2.1
    k.box(OAK, 0.05, 2.5, 0.38, x - w / 2, 0, z, 0, 0.01).box(OAK, 0.05, 2.5, 0.38, x + w / 2, 0, z, 0, 0.01)
    for (let s = 0; s < 6; s++) {
      const y = 0.06 + s * 0.48
      k.box(OAK, w, 0.04, 0.38, x, y, z, 0, 0.01)
      if (s === 5) continue
      for (let bx = x - w / 2 + 0.1; bx < x + w / 2 - 0.12;) {
        const bw = 0.05 + roll() * 0.055
        if (roll() > 0.16) k.box(BOOKS[Math.floor(roll() * 7)]!, bw, 0.24 + roll() * 0.14, 0.24, bx + bw / 2, y + 0.04, z + 0.02, 0, 0)
        else bx += 0.16
        bx += bw + 0.008
      }
    }
    k.add(new THREE.SphereGeometry(0.42, 28, 18).scale(1, 0.62, 1), '#efe9dd', 6.4, 0.25, 1.3)
  },
  // 咖啡吧台
  (k, t) => {
    k.box(WHITE, 2.5, 0.92, 0.62, 6.5, 0, -3.1).box(OAK, 2.6, 0.06, 0.72, 6.5, 0.92, -3.1, 0, 0.015)
    k.box(DARK, 0.5, 0.46, 0.4, 7.1, 0.98, -3.15, 0, 0.05).box('#c9ccd0', 0.38, 0.05, 0.3, 7.1, 1.0, -2.98, 0, 0.01)
    for (let c = 0; c < 4; c++) k.rod(c % 2 ? '#ffffff' : t.soft, 0.055, 0.042, 0.09, 5.7 + c * 0.2, 0.98, -3.0, 16)
    k.box(OAK, 1.9, 0.045, 0.26, 6.7, 1.95, -D / 2 + 0.28, 0, 0.01)
    for (let c = 0; c < 6; c++) k.rod(BOOKS[c]!, 0.07, 0.07, 0.17 + (c % 3) * 0.05, 5.95 + c * 0.28, 1.995, -D / 2 + 0.28, 16)
    for (const x of [5.9, 6.9]) k.rod(t.soft, 0.2, 0.19, 0.07, x, 0.66, -2.2).rod(DARK, 0.025, 0.025, 0.66, x, 0, -2.2, 10).rod(DARK, 0.16, 0.18, 0.02, x, 0, -2.2)
  },
  // 白板和懒人沙发
  (k, t) => {
    k.box('#ffffff', 2.2, 1.25, 0.06, 6.55, 0.9, -3.3, 0, 0.02).box('#c9ccd0', 2.3, 0.04, 0.12, 6.55, 0.86, -3.27, 0, 0.01)
    for (const [w, x, y] of [[0.9, 6.05, 1.86], [1.3, 6.25, 1.64], [0.7, 5.95, 1.42]] as const) k.box(t.soft, w, 0.06, 0.01, x, y, -3.264, 0, 0)
    k.box('#e8c66b', 0.26, 0.26, 0.01, 7.2, 1.6, -3.264, 0, 0).box('#e8a58c', 0.26, 0.26, 0.01, 7.2, 1.24, -3.264, 0, 0)
    for (const x of [5.6, 7.5]) k.rod('#c9ccd0', 0.025, 0.025, 0.9, x, 0, -3.3, 10).box('#c9ccd0', 0.05, 0.03, 0.5, x, 0, -3.3, 0, 0.01)
    k.add(new THREE.SphereGeometry(0.5, 28, 18).scale(1, 0.62, 1), t.soft, 6.1, 0.3, -0.6)
    k.add(new THREE.SphereGeometry(0.46, 28, 18).scale(1, 0.6, 1), '#ece3d2', 6.5, 0.27, 0.9)
  },
  // 乒乓球桌
  (k) => {
    k.box('#6fa08f', 1.5, 0.06, 2.7, 6.45, 0.72, -0.4, 0, 0.01).box('#ffffff', 0.03, 0.005, 2.7, 6.45, 0.781, -0.4, 0, 0).box('#ffffff', 1.62, 0.15, 0.02, 6.45, 0.78, -0.4, 0, 0)
    for (const x of [5.85, 7.05]) for (const z of [-1.5, 0.7]) k.box(DARK, 0.07, 0.72, 0.07, x, 0, z, 0, 0.01)
    k.add(new THREE.CylinderGeometry(0.09, 0.09, 0.015, 20), '#c4604a', 6.2, 0.79, 0.5).add(new THREE.SphereGeometry(0.03, 12, 8), '#ffffff', 6.7, 0.81, 0.1)
  },
]

/** 左墙边的长沙发，来几个人就多长 */
export function sofa(n: number, i: number) {
  const k = new Kit(), { length } = sofaLayout(n), c = THEMES[i % THEMES.length]!.soft, z = 0.3, x = SOFA.x
  k.box(c, 0.95, 0.24, length, x, 0.12, z, 0, 0.08).box(c, 0.28, 0.62, length, x - 0.42, 0.2, z, 0, 0.11)
  for (const s of [-1, 1]) k.box(c, 0.95, 0.4, 0.2, x, 0.14, z + s * (length / 2 - 0.02), 0, 0.09)
  const seats = Math.max(2, Math.round(length / 1.1)), w = (length - 0.3) / seats
  for (let s = 0; s < seats; s++) k.box(c, 0.72, 0.14, w - 0.02, x + 0.1, 0.32, z + (s - (seats - 1) / 2) * w, 0, 0.055)
  return k.merge()
}

/** 前面和右边的玻璃栏板 */
export function glazing() {
  const front = new THREE.BoxGeometry(W - 0.2, 0.72, 0.025).translate(0, 0.38, D / 2 - 0.02), side = new THREE.BoxGeometry(0.025, 0.72, D - 0.2).translate(W / 2 - 0.02, 0.38, 0)
  return mergeGeometries([front, side])
}
/** 敞开的那个角上的细柱子，撑住上面一层。单独打开时没有上一层，就不画 */
export const post = () => new Kit().rod(WHITE, 0.06, 0.06, H, W / 2 - 0.16, 0, D / 2 - 0.16, 20).merge()
export function rails() {
  return new Kit().box('#ffffff', W - 0.1, 0.05, 0.06, 0, 0.74, D / 2 - 0.02, 0, 0.01).box('#ffffff', 0.06, 0.05, D - 0.1, W / 2 - 0.02, 0.74, 0, 0, 0.01).merge()
}

/** 屋顶花园 */
export function roofGarden() {
  const k = new Kit()
  k.box(WHITE, W + 0.36, SLAB, D + 0.36, 0, -SLAB, 0, 0, 0.05).box('#d9bd98', W - 0.3, 0.04, D - 0.3, 0, 0, 0, 0, 0.01)
  k.box('#a9c795', 5.4, 0.1, D - 0.9, -4.9, 0.03, 0, 0, 0.05)
  tree(k, -6.3, -1.4, 2.5, 3, 0.1)
  tree(k, -4.0, 0.7, 1.9, 5, 0.1)
  for (const [x, z, h] of [[-7.1, 2.4, 0.8], [2.2, -3.1, 1], [3.5, -3.1, 0.85], [7.3, -3.1, 1.1]] as const) plant(k, x, z, h, Math.round(x * 10) + 90, 0.03)
  // 遮阳伞、一圈凳子
  k.rod('#ffffff', 0.035, 0.035, 2, 4.4, 0, 0.4, 12).add(new THREE.ConeGeometry(1.35, 0.42, 8), '#eadfc9', 4.4, 2.1, 0.4)
  k.rod(OAK, 0.55, 0.55, 0.05, 4.4, 0.6, 0.4, 32)
  for (const [x, z] of [[3.4, 0.6], [5.4, 0.2], [4.6, 1.4]] as const) k.rod(THEMES[2]!.soft, 0.21, 0.19, 0.4, x, 0.03, z)
  k.box('#ffffff', W, 0.035, 0.05, 0, 0.6, D / 2, 0, 0.01).box('#ffffff', 0.05, 0.035, D, W / 2, 0.6, 0, 0, 0.01)
  for (let x = -W / 2; x <= W / 2; x += 4) k.rod('#ffffff', 0.02, 0.02, 0.6, x, 0, D / 2, 8)
  for (let z = -D / 2; z < D / 2; z += 3.8) k.rod('#ffffff', 0.02, 0.02, 0.6, W / 2, 0, z, 8)
  return k.merge()
}

/** 楼下的草坪、小路和树，像沙盘的底座 */
export function garden() {
  const k = new Kit(), w = 31, d = 17, r = 3, s = new THREE.Shape()
  s.absarc(w / 2 - r, d / 2 - r, r, 0, Math.PI / 2).absarc(-w / 2 + r, d / 2 - r, r, Math.PI / 2, Math.PI)
    .absarc(-w / 2 + r, -d / 2 + r, r, Math.PI, Math.PI * 1.5).absarc(w / 2 - r, -d / 2 + r, r, Math.PI * 1.5, Math.PI * 2)
  k.add(new THREE.ExtrudeGeometry(s, { depth: 0.5, bevelSize: 0.08, bevelThickness: 0.08, bevelSegments: 3, curveSegments: 16 }).rotateX(-Math.PI / 2), '#bccfa9', 0, -0.66, 0.6)
  // 楼前的石板路
  k.box('#e9e3d8', W + 2.4, 0.03, D + 2.6, 0, -0.08, 0.5, 0, 0.01).box('#e9e3d8', 2.6, 0.03, 5, 2, -0.08, 6.6, 0, 0.01)
  const trees: [number, number, number][] = [[11.2, -4.6, 5], [13, -1.6, 3.8], [11.6, 2.6, 3], [-14, -4.6, 2.6]]
  trees.forEach(([x, z, h], i) => tree(k, x, z, h, i + 1, -0.08))
  for (const [x, z, h] of [[-10.6, 4.4, 0.55], [-9.9, 5, 0.42], [9.9, 5.4, 0.5], [10.7, 5, 0.38], [-4.5, 6.6, 0.45], [6.6, 6.9, 0.42]] as const) {
    k.add(new THREE.IcosahedronGeometry(1, 3).scale(h * 1.25, h, h * 1.1), LEAF[1]!, x, h * 0.55 - 0.08, z)
  }
  return k.merge()
}
