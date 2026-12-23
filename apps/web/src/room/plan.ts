/** 一层楼的平面图：方的，后墙和左墙是实的，前面和右边敞着。原点在地面正中，+Z 朝前 */
export const ROOM = { w: 16, d: 7.6 }
export const DESK = { height: 0.74, depth: 0.8, seat: -0.77 }
export const SOFA = { x: -6.72, seat: -6.5 }
/** 镜头平时从右前方看过来，站着的人也朝这边 */
export const FRONT = 0.42

export interface Spot2 { x: number; z: number; turn: number }

/** n 张桌子怎么摆：不超过 7 张排一排，多了排两排，前后错开，谁也不挡谁 */
export function deskLayout(n: number) {
  const rows = n > 7 ? 2 : 1, per = Math.max(1, Math.ceil(n / rows))
  const gap = Math.min(2.15, 9.6 / per), width = Math.min(1.6, gap - 0.42)
  // 镜头从右边斜着看，后排本来就会露出来一些，差多少补多少
  const shift = Math.max(0, gap / 2 - 0.82)
  const desk = (i: number) => {
    const row = Math.floor(i / per), count = row ? n - per : per
    return { x: 0.45 + ((i % per) - (count - 1) / 2) * gap + row * shift, z: rows === 1 ? -1.7 : row ? -0.1 : -2.4 }
  }
  return { gap, width, desk, seat: (i: number): Spot2 => ({ x: desk(i).x, z: desk(i).z + DESK.seat, turn: 0 }) }
}
/** 人坐在左墙边的长沙发上，脸朝右 */
export function sofaLayout(n: number) {
  const gap = Math.min(0.92, 5.3 / Math.max(n, 1))
  return { length: Math.max(2.3, gap * n + 0.55), seat: (i: number): Spot2 => ({ x: SOFA.seat, z: 0.3 + (i - (n - 1) / 2) * gap, turn: Math.PI / 2 }) }
}
/** 等批准的几个人走到前面，站成一排 */
export const askingSpot = (i: number, n: number): Spot2 => ({ x: 0.9 + (i - (n - 1) / 2) * Math.min(1.35, 7.5 / n), z: 1.75, turn: FRONT })
