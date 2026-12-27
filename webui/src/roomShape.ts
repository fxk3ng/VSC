// The outline of a room from above, in cm. x runs across (left to right), y away from
// the wall behind the loudspeakers, which is at the top. The corners go round clockwise
// and touch the left and the upper edge at 0. A plain rectangle has no list of corners.
import type { Place, Room } from './placement'

export type Corner = [number, number]
export type Shape = 'rect' | 'L' | 'T' | 'U' | 'cut'

export const cornersOf = (r: Room): Corner[] => (r.corners.length ? r.corners : [[0, 0], [r.width, 0], [r.width, r.length], [0, r.length]])
const at = <T,>(c: T[], i: number) => c[(i + c.length) % c.length]
const turnAt = (c: Corner[], i: number) => { const [a, b, d] = [at(c, i - 1), at(c, i), at(c, i + 1)]; return (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]) }
const inner = (c: Corner[], i: number) => turnAt(c, i) < 0                                          // a corner that points into the room
export const area = (c: Corner[]) => c.reduce((s, [x, y], i) => { const [u, v] = at(c, i + 1); return s + (x * v - u * y) / 2 }, 0)

export function shapeOf(r: Room): Shape {
  const c = r.corners, dents = c.map((_, i) => i).filter((i) => inner(c, i))
  return !c.length ? 'rect' : c.length === 5 ? 'cut' : dents.length < 2 ? 'L' : dents[1] - dents[0] === 1 || dents[1] - dents[0] === c.length - 1 ? 'U' : 'T'
}
export function shaped(r: Room, s: Shape): Room {
  const w = r.width, l = r.length, f = (v: number) => Math.round(v / 10) * 10
  const c: Record<Shape, Corner[]> = {
    rect: [],
    L: [[0, 0], [w, 0], [w, f(0.55 * l)], [f(0.55 * w), f(0.55 * l)], [f(0.55 * w), l], [0, l]],
    T: [[0, 0], [w, 0], [w, f(0.65 * l)], [f(0.75 * w), f(0.65 * l)], [f(0.75 * w), l], [f(0.25 * w), l], [f(0.25 * w), f(0.65 * l)], [0, f(0.65 * l)]],
    U: [[0, 0], [w, 0], [w, l], [f(0.7 * w), l], [f(0.7 * w), f(0.75 * l)], [f(0.3 * w), f(0.75 * l)], [f(0.3 * w), l], [0, l]],
    cut: [[0, 0], [w, 0], [w, l - f(0.25 * w)], [w - f(0.25 * w), l], [0, l]],
  }
  return { ...r, corners: c[s] }
}
// The size follows from the corners, and they begin at 0.
const from = (r: Room, c: Corner[]): { room: Room; dx: number; dy: number } => {
  const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]), dx = -Math.min(...xs), dy = -Math.min(...ys)
  return { room: { ...r, width: Math.max(...xs) + dx, length: Math.max(...ys) + dy, corners: r.corners.length ? c.map(([x, y]) => [x + dx, y + dy]) : [] }, dx, dy }
}
// By a quarter, clockwise: the loudspeakers are then at another wall.
export const turned = (r: Room): Room => from(r, cornersOf(r).map(([x, y]) => [r.length - y, x])).room
export const mirrored = (r: Room): Room => from(r, cornersOf(r).map(([x, y]): Corner => [r.width - x, y]).reverse()).room

// ---- walls ----
export type Wall = { i: number; a: Corner; b: Corner; across: boolean; straight: boolean; size: number }     // across: it runs from left to right
export const walls = (r: Room): Wall[] => { const c = cornersOf(r); return c.map((a, i) => { const b = at(c, i + 1), across = a[1] === b[1]; return { i, a, b, across, straight: across || a[0] === b[0], size: Math.hypot(b[0] - a[0], b[1] - a[1]) } }) }
export const LIMITS = { wall: 10, room: 1500 }

const crossing = (a: Corner, b: Corner, c: Corner, d: Corner) => {
  const s = (p: Corner, q: Corner, r: Corner) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]))
  return s(a, b, c) * s(a, b, d) < 0 && s(c, d, a) * s(c, d, b) < 0
}
export function sound(c: Corner[]): boolean {
  if (c.length < 4 || c.length > 12 || c.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)) || area(c) < 20000) return false
  for (let i = 0; i < c.length; i++) {
    if (Math.hypot(at(c, i + 1)[0] - c[i][0], at(c, i + 1)[1] - c[i][1]) < LIMITS.wall) return false
    for (let k = i + 1; k < c.length; k++) if (crossing(c[i], at(c, i + 1), c[k], at(c, k + 1))) return false
    if (c.some((p, k) => k !== i && k !== (i + 1) % c.length && near(c[i], at(c, i + 1), p) < LIMITS.wall)) return false
  }
  return Math.max(...c.map((p) => p[0])) <= LIMITS.room && Math.max(...c.map((p) => p[1])) <= LIMITS.room
}
const near = (a: Corner, b: Corner, p: Corner) => {
  const d = [b[0] - a[0], b[1] - a[1]], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / (d[0] ** 2 + d[1] ** 2)))
  return Math.hypot(a[0] + t * d[0] - p[0], a[1] + t * d[1] - p[1])
}
// As far as the shape allows, if not all the way. Loudspeakers and seat stay where they are in the room.
export type Moved = { room: Room; dx: number; dy: number }
function shift(r: Room, corners: number[], axis: 0 | 1, d: number): Moved {
  const c = cornersOf(r)
  for (let t = 1; t > 0.02; t -= 0.05) {
    const v = Math.round(d * t), x = c.map((p, i): Corner => (corners.includes(i) ? (axis ? [p[0], p[1] + v] : [p[0] + v, p[1]]) : p)), n = from(r, x)
    if (v && sound(cornersOf(n.room)) && area(x) > 0) return n
  }
  return { room: r, dx: 0, dy: 0 }
}
// A wall that runs along an axis is pushed in or out.
export const pushed = (r: Room, i: number, d: number): Moved => { const w = walls(r)[i]; return shift(r, [i, (i + 1) % walls(r).length], w.across ? 1 : 0, d) }
// A wall gets another length: one of the two next to it moves. A slanted one first, then one that ends at a
// corner pointing into the room, so that what was measured on the outside stays; otherwise the one further right or down.
export function resized(r: Room, i: number, size: number): Moved {
  const c = cornersOf(r), n = c.length, all = walls(r), w = all[i], axis = w.across ? 0 : 1, k = (i + 1) % n
  const ends = [{ wall: all[(i - 1 + n) % n], corner: i }, { wall: all[k], corner: k }]
  const rank = (e: (typeof ends)[number]) => (!e.wall.straight ? 4 : inner(c, e.wall.i) || inner(c, (e.wall.i + 1) % n) ? 2 : 0) + (c[e.corner][axis] === Math.max(w.a[axis], w.b[axis]) ? 1 : 0)
  const end = rank(ends[0]) > rank(ends[1]) ? ends[0] : ends[1], out = Math.sign(c[end.corner][axis] - c[end.corner === i ? k : i][axis])
  return shift(r, end.wall.straight ? [end.wall.i, (end.wall.i + 1) % n] : [end.corner], axis, out * (size - w.size))
}

// ---- inside ----
export const inside = (c: Corner[], x: number, y: number) => c.reduce((s, a, i) => { const b = at(c, i + 1); return a[1] > y !== b[1] > y && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] ? !s : s }, false)
export const sees = (c: Corner[], a: Corner, b: Corner) => !c.some((p, i) => crossing(a, b, p, at(c, i + 1)))
// How far it is to the first wall in one direction.
export function reach(c: Corner[], x: number, y: number, dx: number, dy: number): number {
  let best = Infinity
  c.forEach((a, i) => {
    const b = at(c, i + 1), e = [b[0] - a[0], b[1] - a[1]], det = dx * e[1] - dy * e[0]
    if (Math.abs(det) < 1e-9) return
    const t = ((a[0] - x) * e[1] - (a[1] - y) * e[0]) / det, u = ((a[0] - x) * dy - (a[1] - y) * dx) / det
    if (t > -1e-6 && u >= -1e-9 && u <= 1 + 1e-9) best = Math.min(best, Math.max(0, t))
  })
  return best
}
// From the loudspeakers and the ears to the real walls. front, left: of the left loudspeaker, right: of the right one.
export type Gaps = { front: number; left: number; right: number; back: number }
export function gaps(r: Room, p: Place): Gaps {
  const c = cornersOf(r), x = p.left + p.base
  return { front: Math.min(reach(c, p.left, p.wall, 0, -1), reach(c, x, p.wall, 0, -1)), left: reach(c, p.left, p.wall, -1, 0), right: reach(c, x, p.wall, 1, 0), back: reach(c, p.left + p.base / 2, p.wall + p.seat, 0, 1) }
}
export const spots = (p: Place): [Corner, Corner, Corner] => [[p.left, p.wall], [p.left + p.base, p.wall], [p.left + p.base / 2, p.wall + p.seat]]
export const fits = (r: Room, p: Place) => { const c = cornersOf(r); return spots(p).every(([x, y]) => inside(c, x, y)) && p.high < r.height && p.ear < r.height }
