// Where loudspeakers and seat should stand. No interface and no engine in here.
//
//  1. propose(): before anything is measured. The bass is calculated for a closed
//     room of these dimensions, and the places that keep it even are chosen among
//     those that make a stereo triangle (60 degrees, EBU Tech 3276, ITU-R BS.1116).
//  2. listen(): what a measurement at the seat says: the bass of the left, the
//     right and both together, early reflections, and which one arrives first.
//  3. calibrate(): absorption and dimensions of the calculated room are changed until
//     it explains what was measured. How well it does decides if it is believed.
//  4. suggest(): the calculated change for every move that is allowed, added to
//     what was measured. The next measurement tells if it was right.
//
// The bass is a sum over the modes of a room with upright walls, on any outline (roomModes.ts).
// An equalizer can cut what is too loud, but it cannot fill a hole, so holes count twice as much.
import { fft, FREQS, response, Shot, STEADY } from './measure'
import { Plan, planModes } from './roomModes'
import { Corner, cornersOf, gaps, inside, reach, sees, spots, walls } from './roomShape'

export const SOUND = 343.4                                   // m/s at 20 degrees
// All in cm. length: from the wall behind the loudspeakers to the one opposite. corners: the outline, none for a rectangle.
export type Room = { length: number; width: number; height: number; desk: boolean; depth: number; moveBoxes: number; moveSeat: number; corners: Corner[] }
// wall: from the upper edge of the room to the front of the loudspeakers. left: from its left edge to the middle of the
// left loudspeaker. base: between their middles. seat: from the line between them to the ears. In a room that is no
// rectangle the next wall can be closer than the edge: gaps() in roomShape.ts.
export type Place = { wall: number; left: number; base: number; seat: number; high: number; ear: number }
export const ROOM: Room = { length: 500, width: 400, height: 250, desk: false, depth: 25, moveBoxes: 50, moveSeat: 50, corners: [] }

// ---- the bass, calculated ----
const LOW = FREQS.map((_, i) => i).filter((i) => FREQS[i] >= 25 && FREQS[i] <= 250 && i % 2 === 0)     // 24 per octave
export const BASS = LOW.map((i) => FREQS[i])
// The same for every tone of FREQS, for a plot.
export const atAll = (c: number[]) => FREQS.map((_, i) => { const x = Math.min(c.length - 1, Math.max(0, (i - LOW[0]) / 2)), k = Math.floor(x); return c[k] + (x - k) * ((c[k + 1] ?? c[k]) - c[k]) })
type Box = { l: number; w: number; h: number; soft: number }                                        // m, and how much the walls absorb
type Point = [number, number, number]                                                                // along, across, up; in m
const REACH = 650                                            // modes up to here count (Hz), or the lowest 2500 in a large room

// For one loudspeaker and seats one behind the other: re, im at BASS. 1 = as loud as in the open at 1 m.
type Field = (from: Point, across: number, up: number, seats: number[]) => Float64Array[]
const field = (r: Room, b: Box): Field => (r.corners.length ? outlined(r, b) : modes(b))
const reachOf = (volume: number) => Math.min(REACH, Math.cbrt(1900 * SOUND ** 3 / (Math.PI * volume)))

const plans = new Map<string, Plan>()                        // finding the resonances of an outline takes 0.2 s, so the last ones are kept
function planOf(r: Room): Plan {
  const key = JSON.stringify([r.corners, r.height]), old = plans.get(key)
  if (old) return old
  const c = r.corners.map(([x, y]): Corner => [x / 100, y / 100]), size = c.reduce((s, [x, y], i) => { const [u, v] = c[(i + 1) % c.length]; return s + (x * v - u * y) / 2 }, 0)
  const plan = planModes(c, r.width / 100, r.length / 100, (2 * Math.PI * reachOf(size * r.height / 100) / SOUND) ** 2)
  if (plans.size > 5) plans.delete(plans.keys().next().value!)
  plans.set(key, plan)
  return plan
}
// The same sum on any outline. A room that is a little longer or wider keeps the pattern of its resonances, only their frequencies move.
function outlined(r: Room, b: Box): Field {
  const plan = planOf(r), sx = b.w * 100 / r.width, sy = b.l * 100 / r.length, n = BASS.length, top = (2 * Math.PI * REACH / SOUND) ** 2
  const c = cornersOf(r), size = c.reduce((s, [x, y], i) => { const [u, v] = c[(i + 1) % c.length]; return s + (x * v - u * y) / 2 }, 0) / 1e4 * sx * sy, all = 4 * Math.PI / (size * b.h)
  const layers = new Map<string, Float64Array>()
  const upright = (z: number, up: number) => {
    const key = `${z} ${up}`, old = layers.get(key)
    if (old) return old
    const out = new Float64Array(plan.n * 2 * n)
    for (let q = 0; q < plan.n; q++) for (let m = 0; ; m++) {
      const flat = plan.kx[q] / sx ** 2 + plan.ky[q] / sy ** 2, k2 = flat + (Math.PI * m / b.h) ** 2
      if (m && k2 >= top) break
      const v = all * (m ? 2 : 1) * Math.cos(Math.PI * m * z / b.h) * Math.cos(Math.PI * m * up / b.h), loss = b.soft * (plan.edge[q] + (m ? 4 : 2) / b.h)
      for (let f = 0, o = q * 2 * n; f < n; f++, o += 2) { const k = 2 * Math.PI * BASS[f] / SOUND, x = k2 - k * k, y = k * loss, d = v / (x * x + y * y); out[o] += x * d; out[o + 1] -= y * d }
    }
    layers.set(key, out)
    return out
  }
  return (from, across, up, seats) => {
    const z = upright(from[2], up), a = plan.at(from[1] / sx, from[0] / sy)
    return seats.map((y) => {
      const e = plan.at(across / sx, y / sy), out = new Float64Array(2 * n)
      for (let q = 0; q < plan.n; q++) { const v = a[q] * e[q]; if (Math.abs(v) > 1e-4) for (let f = 0, o = q * 2 * n; f < 2 * n; f++) out[f] += v * z[o + f] }
      return out
    })
  }
}
function modes(b: Box): Field {
  const list: [number, number, number, number][] = [], top = (2 * Math.PI * reachOf(b.l * b.w * b.h) / SOUND) ** 2
  for (let i = 0; (Math.PI * i / b.l) ** 2 < top; i++) for (let j = 0; (Math.PI * i / b.l) ** 2 + (Math.PI * j / b.w) ** 2 < top; j++)
    for (let m = 0; ; m++) { const k2 = (Math.PI * i / b.l) ** 2 + (Math.PI * j / b.w) ** 2 + (Math.PI * m / b.h) ** 2; if (k2 >= top) break; list.push([i, j, m, k2]) }
  const n = BASS.length, re = new Float64Array(list.length * n), im = new Float64Array(list.length * n), all = 4 * Math.PI / (b.l * b.w * b.h)
  list.forEach(([i, j, m, k2], q) => {
    const e = (i ? 2 : 1) * (j ? 2 : 1) * (m ? 2 : 1) * all, loss = b.soft * ((i ? 4 : 2) / b.l + (j ? 4 : 2) / b.w + (m ? 4 : 2) / b.h)
    for (let f = 0; f < n; f++) { const k = 2 * Math.PI * BASS[f] / SOUND, x = k2 - k * k, y = k * loss, d = e / (x * x + y * y); re[q * n + f] = x * d; im[q * n + f] = -y * d }
  })
  const rows = 1 + Math.max(...list.map((x) => x[0]))
  return (from, across, up, seats) => {
    const part = new Float64Array(rows * n * 2), c = (i: number, x: number, size: number) => Math.cos(Math.PI * i * x / size)
    list.forEach(([i, j, m], q) => {
      const v = c(i, from[0], b.l) * c(j, from[1], b.w) * c(m, from[2], b.h) * c(j, across, b.w) * c(m, up, b.h)
      if (Math.abs(v) > 1e-4) for (let f = 0, o = i * n * 2; f < n; f++, o += 2) { part[o] += v * re[q * n + f]; part[o + 1] += v * im[q * n + f] }
    })
    return seats.map((y) => {
      const out = new Float64Array(2 * n)
      for (let i = 0; i < rows; i++) { const v = c(i, y, b.l); for (let f = 0; f < 2 * n; f++) out[f] += v * part[i * n * 2 + f] }
      return out
    })
  }
}
type Bass = [number[], number[], number[]]                   // left, right, both together, in dB at BASS
const smooth = (p: number[]) => p.map((_, i) => { let s = 0, n = 0; for (let k = Math.max(0, i - 2); k <= Math.min(p.length - 1, i + 2); k++) { s += p[k]; n++ } return 10 * Math.log10(s / n + 1e-12) })
const power = (x: Float64Array) => BASS.map((_, f) => x[2 * f] ** 2 + x[2 * f + 1] ** 2)
const together = (l: Float64Array, r: Float64Array): Bass => [smooth(power(l)), smooth(power(r)), smooth(power(l.map((v, i) => v + r[i])))]
const boxOf = (r: Room, soft = 0.04): Box => ({ l: r.length / 100, w: r.width / 100, h: r.height / 100, soft })
const points = (p: Place): Point[] => [p.left, p.left + p.base].map((x) => [p.wall / 100, x / 100, p.high / 100])
const calculated = (at: Field, p: Place, scale: Box, r: Room): Bass => {
  const [sy, sx, sz] = [scale.l * 100 / r.length, scale.w * 100 / r.width, scale.h * 100 / r.height]     // the calibrated room is a little larger or smaller
  const [l, q] = points(p).map(([y, x, z]) => at([y * sy, x * sx, z * sz], (p.left + p.base / 2) / 100 * sx, p.ear / 100 * sz, [(p.wall + p.seat) / 100 * sy])[0])
  return together(l, q)
}

// How uneven the bass is, in dB, from the lowest tone the loudspeaker plays on.
const uneven1 = (c: number[], from: number) => {
  const x = c.filter((_, i) => BASS[i] >= from), m = x.reduce((s, v) => s + v, 0) / x.length
  return x.reduce((s, v) => s + (v < m ? 1 : 0.25) * (v - m) ** 2, 0) / x.length
}
export const uneven = (b: Bass, from: number) => Math.sqrt(b.reduce((s, c) => s + uneven1(c, from), 0) / b.length)

// ---- what was measured at the seat ----
export type Early = { side: number; ms: number; db: number }
export type Trial = {
  place: Place; date: string; mic: string
  bass: Bass                                                 // without the microphone's errors
  later: number                                              // seconds the right one arrives later
  louder: number                                             // dB the right one is louder, 300 Hz to 3 kHz
  early: Early[]                                             // 1 to 8 kHz, against the direct sound
  rt?: number[]                                              // reverberation times, see reverb.ts. Not in checks before 1.2
}
const round = (v: number, step: number) => Math.round(v / step) * step

export function listen(shots: Shot[], place: Place, mic: string, cal?: number[]): Trial {
  const [l, r] = shots, d = Math.round((r.at - l.at) * l.rate)
  const both: Shot = { ...l, ir: l.ir.map((v, i) => v + (r.ir[i - d] ?? 0)) }
  const bass = [l, r, both].map((s) => { const c = response(s, STEADY).db; return smooth(LOW.map((i) => 10 ** ((c[i] - (cal?.[i] ?? 0)) / 10))).map((v) => round(v, 0.1)) }) as Bass
  const level = (s: Shot) => { const c = response(s, { gateMs: 5, cycles: 3 }).db.filter((_, i) => FREQS[i] >= 300 && FREQS[i] <= 3000); return c.reduce((t, v) => t + v, 0) / c.length }
  return { place, date: new Date().toISOString(), mic, bass, later: r.at - l.at, louder: level(r) - level(l), early: shots.flatMap((s, side) => early(s).map((e) => ({ side, ...e }))) }
}

// Peaks of the envelope between 1 and 8 kHz in the first 15 ms.
export const LIMIT = -10, WITHIN = 15
export function early(s: Shot): { ms: number; db: number }[] {
  const n = 2 ** Math.ceil(Math.log2(0.04 * s.rate)), at = Math.round(0.002 * s.rate), re = new Float64Array(n), im = new Float64Array(n), end = Math.round(0.022 * s.rate)
  for (let i = 0; i < end; i++) re[i] = (s.ir[s.direct - at + i] ?? 0) * Math.min(1, i / (at / 2), (end - i) / (at / 2))
  fft(re, im)
  for (let k = 0; k < n; k++) {
    const f = k * s.rate / n, v = k < n / 2 && f > 0 ? Math.min(1, Math.log2(f / 700) * 2, Math.log2(11000 / f) * 2) : 0, g = v > 0 ? (0.5 - 0.5 * Math.cos(Math.PI * v)) : 0
    re[k] *= g; im[k] *= g
  }
  fft(re, im, true)
  const w = Math.max(1, Math.round(0.00012 * s.rate)), raw = re.map((v, i) => v * v + im[i] * im[i])
  const e = Array.from(raw, (_, i) => { let t = 0; for (let k = i - w; k <= i + w; k++) t += raw[(k + n) % n]; return t })
  const top = Math.max(...e.slice(at - 2 * w, at + 3 * w)), gap = Math.round(0.00025 * s.rate), out: { ms: number; db: number }[] = []
  for (let i = at + Math.round(0.00035 * s.rate); i < at + WITHIN / 1000 * s.rate; i++) {
    const db = 10 * Math.log10(e[i] / top + 1e-9)
    if (db > LIMIT - 5 && e[i] === Math.max(...e.slice(i - gap, i + gap + 1)) && Math.min(...e.slice(Math.max(at, i - 3 * gap), i)) < e[i] / 2) out.push({ ms: round((i - at) / s.rate * 1000, 0.01), db: round(db, 0.1) })
  }
  return out
}

// ---- which surface is it ----
export type Surface = 'front' | 'back' | 'left' | 'right' | 'floor' | 'ceiling' | 'desk'
export const DESK = 74                                       // cm, the height of a usual one
export type Bounce = { surface: Surface; ms: number; far: number; at: Point }        // far: how many m more it travels. at: where it bounces
export function bounces(r: Room, p: Place, side: number): Bounce[] {
  const [y, x, z] = points(p)[side], ear: Point = [(p.wall + p.seat) / 100, (p.left + p.base / 2) / 100, p.ear / 100], c = cornersOf(r), h = r.height / 100, out: Bounce[] = []
  const far = (q: Point) => Math.hypot(...q.map((v, i) => v - ear[i])), direct = far([y, x, z])
  const add = (surface: Surface, q: Point, at: Point) => out.push({ surface, far: far(q) - direct, ms: (far(q) - direct) / SOUND * 1000, at })
  for (const w of walls(r)) {
    // The mirror image behind this wall. It counts if the way really leads over the wall, with nothing in between.
    const [ax, ay] = [w.a[0] / 100, w.a[1] / 100], [dx, dy] = [(w.b[0] - w.a[0]) / w.size, (w.b[1] - w.a[1]) / w.size], behind = (x - ax) * dy - (y - ay) * dx, there = (ear[1] - ax) * dy - (ear[0] - ay) * dx
    if (behind * there <= 0) continue
    const q: Point = [y + 2 * behind * dx, x - 2 * behind * dy, z], t = behind / (behind + there), at = q.map((v, i) => v + t * (ear[i] - v)) as Point, along = ((at[1] - ax) * dx + (at[0] - ay) * dy) * 100
    if (along < 0 || along > w.size) continue
    const inwards = (v: number, to: number) => (v + (to - v) * 1e-6) * 100
    if (!sees(c, [x * 100, y * 100], [inwards(at[1], x), inwards(at[0], y)]) || !sees(c, [inwards(at[1], ear[1]), inwards(at[0], ear[0])], [ear[1] * 100, ear[0] * 100])) continue
    add(Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'front' : 'back') : dy > 0 ? 'right' : 'left', q, at)
  }
  if (sees(c, [x * 100, y * 100], [ear[1] * 100, ear[0] * 100])) {
    const flat: [Surface, number][] = [['ceiling', h]]
    if (!r.desk) flat.push(['floor', 0]); else if (p.high > DESK + 5 && p.ear > DESK + 5) flat.push(['desk', DESK / 100])          // the desk hides the floor behind it
    for (const [surface, up] of flat) { const q: Point = [y, x, 2 * up - z], t = (up - q[2]) / (ear[2] - q[2]); add(surface, q, q.map((v, i) => v + t * (ear[i] - v)) as Point) }
  }
  return out
}
export type Found = Early & { sides: number[]; far: number; from: Bounce | null }
// What a reflection comes from, by how much later it arrives. The tape is off by a few cm, so there is some room.
// In the first 0.7 ms it can also be the loudspeaker itself, its crossover or its edges: there only a known surface counts.
const OWN = 0.7
export function explain(r: Room, t: Trial): Found[] {
  const all = t.early.filter((e) => e.db > LIMIT).flatMap((e): Found[] => {
    const near = bounces(r, t.place, e.side).map((b) => ({ b, off: Math.abs(b.ms - e.ms) })).sort((a, b) => a.off - b.off)[0]
    const from = near && near.off < (e.ms < OWN ? 0.12 : 0.25 + 0.04 * e.ms) ? near.b : null
    return from || e.ms >= OWN ? [{ ...e, sides: [e.side], far: e.ms / 1000 * SOUND, from }] : []
  })
  const out: Found[] = []
  for (const e of all.sort((a, b) => b.db - a.db)) {
    const twin = out.find((o) => o.from?.surface === e.from?.surface && Math.abs(o.ms - e.ms) < 0.4)
    if (!twin) out.push(e); else if (!twin.sides.includes(e.side)) twin.sides.push(e.side)
  }
  return out
}

// ---- the calculated room is fitted to what was measured ----
export type Fit = { box: Box; from: number; trust: number }  // from: the lowest tone of the loudspeakers. trust: the part of the ups and downs it explains, 0 to 1
const ENDS = [20, 25, 32, 40, 50, 63, 80, 100, 125, 160, 200]
const part = BASS.map((f) => (f >= 30 && f <= 200 ? 1 : 0))
export function calibrate(r: Room, trials: Trial[]): Fit {
  const total = (c: number[][], cut: number) => {
    let sum = 0
    for (const x of c) {
      const y = x.map((v, i) => v + 10 * Math.log10(1 + (cut / BASS[i]) ** 6)), use = y.filter((_, i) => part[i]), m = use.reduce((s, v) => s + v, 0) / use.length
      sum += use.reduce((s, v) => s + Math.min(100, (v - m) ** 2), 0) / use.length
    }
    return sum / c.length
  }
  let box = boxOf(r), from = 40, best = Infinity
  const tryIt = (b: Box) => { const f = field(r, b), diffs = trials.flatMap((t) => { const c = calculated(f, t.place, b, r); return [0, 1, 2].map((k) => t.bass[k].map((v, i) => v - c[k][i])) })
    for (const cut of ENDS) { const e = total(diffs, cut); if (e < best - 1e-9) { best = e; box = b; from = cut } } }
  tryIt(box)
  for (const step of [0.03, 0.015]) {
    for (const soft of [0.4, 0.65, 1.5, 2.3]) tryIt({ ...box, soft: Math.min(0.2, Math.max(0.008, box.soft * soft)) })
    for (const k of ['l', 'w', 'h'] as const) { const was = box[k]; for (const d of [-2, -1, 1, 2]) { const v = was * (1 + d * step); if (Math.abs(v / boxOf(r)[k] - 1) < 0.08) tryIt({ ...box, [k]: v }) } }
  }
  const plain = total(trials.flatMap((t) => t.bass), from)
  return { box, from: Math.max(30, from), trust: Math.max(0, 1 - best / plain) }
}

// ---- moving things ----
export type Move = { place: Place; what: 'boxes' | 'seat' | 'both'; before: number; after: number }
export const angle = (p: Place) => 2 * Math.atan(p.base / 2 / p.seat) * 180 / Math.PI
const HEAD = [-10, 0, 10]                                     // cm: it has to be good around the head, not at one point
// What speaks against a place besides the bass, in dB as well.
const against = (r: Room, p: Place) => { const g = gaps(r, p); return 0.5 * ((angle(p) - 60) / 10) ** 2 + 2 * Math.max(0, (100 - g.back) / 60) ** 2 + Math.min(2, ((g.left - g.right) / 100) ** 2) }

function search(r: Room, box: Box, from: number, places: Place[]) {
  const at = field(r, box), [sy, sx, sz] = [box.l * 100 / r.length, box.w * 100 / r.width, box.h * 100 / r.height]
  // Seats behind each other are calculated together.
  const groups = new Map<string, Place[]>()
  for (const p of places) { const k = `${p.wall} ${p.left} ${p.base}`; groups.set(k, [...(groups.get(k) ?? []), p]) }
  const out: { p: Place; bass: number }[] = []
  for (const g of groups.values()) {
    const seats = g.flatMap((p) => HEAD.map((d) => (p.wall + p.seat + d) / 100 * sy)), [l, q] = points(g[0]).map(([y, x, z]) => at([y * sy, x * sx, z * sz], (g[0].left + g[0].base / 2) / 100 * sx, g[0].ear / 100 * sz, seats))
    g.forEach((p, i) => out.push({ p, bass: Math.sqrt(HEAD.reduce((s, _, k) => s + uneven(together(l[3 * i + k], q[3 * i + k]), from) ** 2, 0) / 3) }))
  }
  return out
}
const range = (from: number, to: number, step: number) => Array.from({ length: Math.max(0, Math.floor((to - from) / step + 1e-6) + 1) }, (_, i) => from + i * step)
const least = <T,>(all: T[], of: (x: T) => number): T | undefined => all.reduce<T | undefined>((m, x) => (m === undefined || of(x) < of(m) ? x : m), undefined)

// Enough room around everything, and nothing between loudspeakers and seat.
export function stands(r: Room, p: Place, side = 20, behind = 40): boolean {
  const c = cornersOf(r), [a, b, ear] = spots(p)
  if (![a, b, ear].every(([x, y]) => inside(c, x, y)) || !sees(c, a, ear) || !sees(c, b, ear)) return false
  const g = gaps(r, p)
  return g.front >= r.depth + 5 && g.left >= side && g.right >= side && g.back >= behind
}
// A triangle at the widest wall, without any calculation.
export function roughly(r: Room): Place {
  const w = walls(r).filter((x) => x.across && x.b[0] > x.a[0]).reduce((m, x) => (x.size > m.size ? x : m)), mid = (w.a[0] + w.b[0]) / 2, ear = Math.min(120, r.height - 40)
  for (let base = Math.min(200, w.size - 60); base > 40; base -= 10) { const p = { wall: w.a[1] + r.depth + 5, left: Math.round(mid - base / 2), base, seat: Math.round(base * Math.sqrt(0.75)), high: ear, ear }; if (stands(r, p)) return p }
  return { wall: w.a[1] + r.depth + 5, left: Math.round(mid - 50), base: 100, seat: 85, high: ear, ear }
}
export function propose(r: Room): Place {
  const ear = Math.min(120, r.height - 40), high = ear, close = r.depth + 5, places: Place[] = [], c = cornersOf(r), few = r.corners.length > 0
  // Every wall that loudspeakers can have behind them. In front of it: the middle of the wall, and the middle of the room at some depths.
  const fronts = walls(r).filter((w) => w.across && w.b[0] > w.a[0]), wide = fronts.filter((w) => w.size >= 200)
  for (const w of wide.length ? wide : [fronts.reduce((m, x) => (x.size > m.size ? x : m))]) {
    const top = w.a[1], centre = (w.a[0] + w.b[0]) / 2, deep = reach(c, centre, top + 1, 0, 1) + 1, mids = new Set([centre])
    if (few) for (const y of [50, 150, 250]) if (y < deep) { const [a, b] = [reach(c, centre, top + y, -1, 0), reach(c, centre, top + y, 1, 0)]; mids.add(Math.round((centre + (b - a) / 2) / 5) * 5) }
    for (const mid of mids) {
      const width = 2 * Math.min(reach(c, mid, top + close, -1, 0), reach(c, mid, top + close, 1, 0))
      const bases = r.desk ? range(100, Math.min(160, width - 60), 10) : range(Math.min(140, width - 100), Math.min(300, width - 120), 20)
      // Close to the wall or well away from it: in between lie the deepest cancellations.
      const away = r.desk ? range(close, close + 40, 5) : range(close, Math.min(0.4 * deep, 200), few ? 20 : 10)
      for (const base of bases.length ? bases : [Math.max(80, width - 100)]) for (const wall of away) for (const more of [-10, 0, 10]) {
        const p = { wall: top + wall, left: Math.round(mid - base / 2), base, seat: Math.round(base * Math.sqrt(0.75) / 5) * 5 + more, high, ear }
        if (stands(r, p, 1, 60)) places.push(p)
      }
    }
  }
  if (!places.length) return roughly(r)
  return least(search(r, boxOf(r), 40, places), ({ p, bass }) => bass + against(r, p) + (r.desk ? 0 : 0.6 * ((p.base - 200) / 100) ** 2))!.p
}

export function suggest(r: Room, now: Trial, fit: Fit): Move[] {
  const { place: p } = now, far = (v: number) => round(v, 5), places: Place[] = [p]
  const mid = p.left + p.base / 2, dw = range(-far(r.moveBoxes), far(r.moveBoxes), 5), dy = range(-far(r.moveSeat), far(r.moveSeat), 5)
  for (const w of dw) for (const b of range(-Math.min(40, far(r.moveBoxes)), Math.min(40, far(r.moveBoxes)), 10)) for (const y of dy) {
    const q = { ...p, wall: p.wall + w, base: p.base + b, left: mid - (p.base + b) / 2, seat: p.seat + y - w }
    if (q.base < 60 || q.seat < 50 || Math.abs(angle(q) - 60) > Math.max(12, Math.abs(angle(p) - 60)) || !stands(r, q)) continue
    places.push(q)
  }
  const all = search(r, fit.box, fit.from, places), here = all[0], measured = uneven(now.bass, fit.from)
  const boxes = (q: Place) => q.wall !== p.wall || q.base !== p.base, seat = (q: Place) => q.wall + q.seat !== p.wall + p.seat
  // The shorter way if two are about as good.
  const cost = ({ p: q, bass }: { p: Place; bass: number }) => bass + against(r, q) + 0.005 * (Math.abs(q.wall - p.wall) + Math.abs(q.base - p.base) / 2 + Math.abs(q.wall + q.seat - p.wall - p.seat))
  const pick = (what: Move['what'], ok: (q: Place) => boolean): Move[] => {
    const best = least(all.slice(1).filter((x) => ok(x.p)), cost)
    return best && cost(best) < cost(here) - 0.5 ? [{ place: best.p, what, before: measured, after: Math.max(0, measured + best.bass - here.bass) }] : []
  }
  const one = [...pick('boxes', (q) => boxes(q) && !seat(q)), ...pick('seat', (q) => !boxes(q))].sort((a, b) => a.after - b.after)
  const two = pick('both', (q) => boxes(q) && seat(q)).filter((m) => !one.length || m.after < one[0].after - 0.4)
  return [...one, ...two]
}

// ---- the holes ----
// More than 6 dB below the rest of the bass. Which wall makes one is not said: all of them do together.
export type Hole = { f: number; db: number; side: number }
export function holes(t: Trial, from: number): Hole[] {
  return t.bass.slice(0, 2).flatMap((c, side) => {
    const x = c.map((v, i) => [BASS[i], v] as const).filter(([f]) => f >= from * 1.1), m = x.reduce((s, [, v]) => s + v, 0) / x.length
    return x.flatMap(([f, v], i): Hole[] => (v - m < -6 && v <= Math.min(...x.slice(i, i + 7).map((q) => q[1])) && x.slice(Math.max(0, i - 6), i).every((q) => q[1] > v) ? [{ f, db: v - m, side }] : []))
  }).sort((a, b) => a.db - b.db)
}

// ---- where the microphone really is ----
// How far to the right of the centre (cm), from which loudspeaker arrives first. y: towards them.
export function sideways(p: Place, later: number, y: number): number {
  const s = p.seat - y, more = later * SOUND * 100, of = (x: number) => Math.hypot(p.base / 2 - x, s) - Math.hypot(p.base / 2 + x, s)
  let a = -p.base / 2, b = p.base / 2
  for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (of(m) > more) a = m; else b = m }
  return (a + b) / 2
}
// The calculated bass at the seat, for tests and drawings.
export const bassAt = (r: Room, p: Place, soft?: number): Bass => calculated(field(r, boxOf(r, soft)), p, boxOf(r, soft), r)
