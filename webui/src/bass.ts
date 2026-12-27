// Several loudspeakers and subwoofers as one system. From a measurement of all of them, at
// one or more places: levels, distances, crossovers, and how subwoofers work together. No
// interface and no engine in here.
//
//  same     All subwoofers play the same.
//  even     Level, delay and polarity of each, so that the bass differs least from seat to
//           seat (Welti and Devantier 2006, "Low-Frequency Optimization Using Multiple
//           Subwoofers"). Their cut filters are left out: the correction comes afterwards.
//  absorb   Those at the back wall play the same inverted, as late as the sound needs to get
//           there, and a little quieter: they take in the wave that those in front send, so the
//           room does not answer (active room absorption, double bass array: Goertz, Wolff
//           and Naumann 2001; Celestinos and Nielsen 2008).
//
// Only level, delay, polarity and the usual crossover: no all-pass filters, and no crossover
// chosen by how the seats differ. Both are patented (docs/DEVELOPMENT.md).
import { average, Average, combine, fft, FREQS, mid, playsFrom, responseOf, Shot, STEADY, Window } from './measure'
import { centreOf, Item, Shots, Who } from './library'
import type { Role } from './speakerSetup'

export const SOUND = 34340                              // cm per second
const TOP = 400                                         // Hz. The bass is calculated with one value per Hz up to here
type Low = { re: Float64Array; im: Float64Array }       // pressure at 0, 1, 2, ... Hz
const make = (): Low => ({ re: new Float64Array(TOP + 1), im: new Float64Array(TOP + 1) })
const dB = (power: number) => 10 * Math.log10(Math.max(power, 1e-30))
const lin = (db: number) => 10 ** (db / 20)
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length)

const lows = new WeakMap<Shot, Low>()
function lowOf(s: Shot): Low {                          // time counts from the direct sound
  const known = lows.get(s)
  if (known) return known
  // To about 3 kHz first, averaged over triangles, which leaves nothing that could fold down.
  const D = Math.max(1, Math.round(s.rate / 3000)), n = Math.floor(s.ir.length / D) - 1, x = new Float64Array(n), t0 = -s.direct / s.rate, end = s.ir.length / s.rate
  for (let j = 0; j < n; j++) {
    let v = 0
    for (let i = 1 - D; i < D; i++) v += (s.ir[(j + 1) * D + i] ?? 0) * (1 - Math.abs(i) / D)
    const t = (j + 1) * D / s.rate, up = Math.min(1, t / 0.02), down = Math.min(1, (end - t) / 0.15)
    x[j] = v * (0.5 - 0.5 * Math.cos(Math.PI * up)) * (0.5 - 0.5 * Math.cos(Math.PI * down))
  }
  const out = make()
  for (let f = 1; f <= TOP; f++) {
    const w = 2 * Math.PI * f, c = Math.cos(w * D / s.rate), d = Math.sin(w * D / s.rate), droop = (Math.PI * f * D / s.rate) / Math.sin(Math.PI * f * D / s.rate)
    let a = Math.cos(w * (t0 + D / s.rate)), b = -Math.sin(w * (t0 + D / s.rate)), re = 0, im = 0
    for (let j = 0; j < n; j++) { re += x[j] * a; im += x[j] * b; const q = a * c + b * d; b = b * c - a * d; a = q }
    out.re[f] = re * droop * droop; out.im[f] = im * droop * droop
  }
  lows.set(s, out)
  return out
}

// Linkwitz-Riley of 4th order, as BassManager in the engine: both parts in phase, together 1.
type Filter = (f: number) => [number, number]
// What filters in front of a loudspeaker and of the subwoofers do to the sound of both together, in dB at FREQS.
export const joined = (hz: number, box: number[], sub: number[]) => (hz <= 0 ? box : FREQS.map((f, i) => { const x = (f / hz) ** 4; return 20 * Math.log10((x * lin(box[i]) + lin(sub[i])) / (1 + x)) }))
export const crossover = (hz: number, high: boolean): Filter => (f) => {
  if (hz <= 0) return high ? [1, 0] : [0, 0]
  const x = f / hz, a = 1 - x * x, b = Math.SQRT2 * x, m = a * a + b * b, r = (a * a - b * b) / (m * m), i = -2 * a * b / (m * m), g = high ? x ** 4 : 1
  return [r * g, i * g]
}
const turn = (seconds: number, gain: number): Filter => (f) => [gain * Math.cos(2 * Math.PI * f * seconds), -gain * Math.sin(2 * Math.PI * f * seconds)]
function add(to: Low, x: Low, ...by: Filter[]) {
  for (let f = 1; f <= TOP; f++) {
    let r = x.re[f], i = x.im[f]
    for (const h of by) { const [a, b] = h(f), q = r * a - i * b; i = r * b + i * a; r = q }
    to.re[f] += r; to.im[f] += i
  }
  return to
}
// Power over a part of an octave, at FREQS up to TOP.
const smooth = (x: Low, octaves = 1 / 24) => {
  const sum = new Float64Array(TOP + 2)
  for (let f = 0; f <= TOP; f++) sum[f + 1] = sum[f] + x.re[f] ** 2 + x.im[f] ** 2
  const upTo = (f: number) => { const p = Math.max(0, Math.min(TOP + 1, f + 0.5)), k = Math.min(TOP, Math.floor(p)); return sum[k] + (p - k) * (sum[k + 1] - sum[k]) }
  return FREQS.filter((f) => f <= TOP).map((f) => { const h = Math.max(0.5, f * (2 ** (octaves / 2) - 1)); return (upTo(f + h) - upTo(f - h)) / (2 * h) })
}

// ---------------------------------------------------------------------------
// The measurement: who played, and at which places.
export type Set = { who: Who[]; shots: Shots; places: string[] }              // places: the one in the middle first
export type Trim = { level: number; delay: number; phase: boolean }           // of one subwoofer: dB, ms, inverted
export const PLAIN: Trim = { level: 0, delay: 0, phase: false }
export const subsOf = (who: Who[]) => who.flatMap((w, i) => (w.role === 'Sub' ? [i] : []))
export const wholeOf = (i: Item, shots: Shots): Set => {
  const some = i.info.places.filter((p) => !i.info.without.includes(p)), use = some.length ? some : i.info.places, first = centreOf(use)
  return { who: i.info.who, shots, places: [first, ...use.filter((p) => p !== first)] }
}
// Everything that takes long, in small portions, so that the page stays alive.
export async function warm(shots: Shots, win: Window, on: () => boolean) {
  let n = 0
  for (const s of Object.values(shots)) { responseOf(s, STEADY); responseOf(s, win); if (++n % 4 === 0) { await new Promise((r) => setTimeout(r)); if (!on()) return } }
}
const shot = (m: Set, place: string, i: number): Shot | undefined => m.shots[`${place}:${i}`]
// The same at one place, all in one time: it begins shortly before the first of them arrives. So
// nothing depends on the latency of the devices.
const heard = new WeakMap<Shot, { zero: number; low: Low }>()
function low(m: Set, place: string, i: number): Low | undefined {
  const s = shot(m, place, i)
  if (!s) return undefined
  const zero = Math.min(...m.who.flatMap((_, k) => shot(m, place, k)?.lag ?? [])) - 0.03, known = heard.get(s)
  if (known?.zero === zero) return known.low
  const x = add(make(), lowOf(s), turn(s.lag - zero, 1))
  heard.set(s, { zero, low: x }); return x
}

// What all subwoofers do together, at each place.
export const together = (m: Set, trims: Trim[]): Low[] => m.places.map((p) => {
  const out = make()
  subsOf(m.who).forEach((i, k) => { const x = low(m, p, i), t = trims[k] ?? PLAIN; if (x) add(out, x, turn(t.delay / 1000, (t.phase ? -1 : 1) * lin(t.level))) })
  return out
})
// From where on they play, and up to where they are heard.
const rangeOf = (m: Set, hz: number): [number, number] => {
  const p = together(m, []).map((x) => smooth(x, 1 / 3)), at = p[0].map((_, i) => dB(mean(p.map((c) => c[i])))), f = FREQS.slice(0, at.length)
  const usual = mean(at.filter((_, i) => f[i] >= 35 && f[i] <= 80)), from = f[Math.max(0, at.findIndex((v) => v > usual - 10))]
  return [Math.min(40, from), Math.max(80, hz)]
}

export type Result = { trims: Trim[]; db: number[]; spread: number[]; apart: number; decay: number; level: number }      // db, spread: at FREQS up to 400 Hz. apart: how much the places differ, dB. decay: ms until it is 20 dB down. level: dB
export function judge(m: Set, trims: Trim[], hz: number): Result {
  const [lo, hi] = rangeOf(m, hz), all = together(m, trims), p = all.map((x) => smooth(x)), n = p[0].length
  const db = Array.from({ length: n }, (_, i) => dB(mean(p.map((c) => c[i])))), dev = Array.from({ length: n }, (_, i) => { const v = p.map((c) => dB(c[i])), a = mean(v); return v.length < 2 ? 0 : Math.sqrt(v.reduce((s, x) => s + (x - a) ** 2, 0) / (v.length - 1)) })
  const inside = FREQS.slice(0, n).map((f, i) => (f >= lo && f <= hi ? i : -1)).filter((i) => i >= 0), over = (c: number[]) => mean(inside.map((i) => c[i]))
  return { trims, db, spread: dev, apart: Math.sqrt(over(dev.map((v) => v * v))), level: over(db), decay: mean(all.map((x) => fall(inTime(x, lo, hz)))) }
}

// The bass against time, 1024 values per second. Without what is below the subwoofers: that is noise.
const SIZE = 1024
function inTime(x: Low, lo: number, hz: number, extra?: Filter): Float64Array {
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE), under = crossover(hz, false), over = crossover(0.7 * lo, true)
  for (let f = 1; f <= TOP; f++) {
    let [a, b] = under(f)
    for (const h of extra ? [over, extra] : [over]) { const [c, d] = h(f), q = a * c - b * d; b = a * d + b * c; a = q }
    const edge = f > TOP - 80 ? 0.5 + 0.5 * Math.cos(Math.PI * (f - TOP + 80) / 80) : 1, r = (x.re[f] * a - x.im[f] * b) * edge, i = (x.re[f] * b + x.im[f] * a) * edge
    re[f] = r; im[f] = i; re[SIZE - f] = r; im[SIZE - f] = -i
  }
  fft(re, im, true)
  return re
}
// Milliseconds from when most of it arrives until what is still to come is 20 dB less.
function fall(x: Float64Array): number {
  let all = 0
  for (const v of x) all += v * v
  let left = all, from = -1
  for (let i = 0; i < x.length; i++) {
    if (from < 0 && left < 0.95 * all) from = i
    if (left < 0.01 * all) return (i - from) * 1000 / SIZE
    left -= x[i] * x[i]
  }
  return x.length * 1000 / SIZE
}

// Those at the back wall: when, and how loud, so that least is left after the first wave. One round
// trip through the room later it would nearly work as well, so EARLY is shorter than that, and of
// two that are about as good the sooner one counts.
const EARLY = 30                                        // ms
export function absorb(m: Set, back: boolean[], hz: number): Trim[] {
  const [lo] = rangeOf(m, hz)
  const part = (b: boolean) => together(m, back.map((x) => ({ ...PLAIN, level: x === b ? 0 : -200 }))), front = part(false), rear = part(true)
  const f = front.map((x) => inTime(x, lo, hz)), start = f.map((x) => { let top = 0; x.forEach((v, i) => { if (Math.abs(v) > Math.abs(x[top])) top = i }); let k = Math.max(0, top - 50); while (Math.abs(x[k]) < 0.3 * Math.abs(x[top])) k++; return k })
  let best = { cost: Infinity, delay: 15, level: 0 }
  const seek = (delays: number[], levels: number[]) => {
    for (const delay of delays) {
      const r = rear.map((x) => inTime(x, lo, hz, turn(delay / 1000, -1)))
      // Early and late: front alone, both, back alone. So the level costs nothing.
      const e = f.map((a, p) => { const b = r[p], s = [0, 0, 0, 0, 0, 0]; for (let i = 0; i < SIZE; i++) { const k = i < start[p] + EARLY ? 0 : 3; s[k] += a[i] * a[i]; s[k + 1] += a[i] * b[i]; s[k + 2] += b[i] * b[i] } return s })
      for (const level of levels) {
        const g = lin(level), cost = (1 + delay / 50) * mean(e.map((s) => (s[3] + 2 * g * s[4] + g * g * s[5]) / (s[0] + 2 * g * s[1] + g * g * s[2])))
        if (cost < best.cost) best = { cost, delay, level }
      }
    }
  }
  const steps = (a: number, b: number, d: number) => Array.from({ length: Math.round((b - a) / d) + 1 }, (_, i) => +(a + i * d).toFixed(2))
  seek(steps(4, 60, 1), steps(-9, 0, 1))
  seek(steps(best.delay - 1, best.delay + 1, 0.1), steps(Math.max(-9, best.level - 1), Math.min(0, best.level + 1), 0.5))
  return back.map((b) => (b ? { level: best.level, delay: best.delay, phase: true } : PLAIN))
}

// Level, delay and polarity of each, from many starting points. Quieter subwoofers count as
// a loss: 10 dB less for 1 dB more alike would be a bad deal.
const LOSS = 0.1, MOST = 10                             // MOST: ms
export async function even(m: Set, hz: number, pause: () => Promise<unknown> = async () => {}): Promise<Trim[]> {
  const subs = subsOf(m.who), [lo, hi] = rangeOf(m, hz), freqs: number[] = []
  for (let f = Math.ceil(lo); f <= hi; f += f < 50 ? 1 : 2) freqs.push(f)
  const K = freqs.length, P = m.places.length, N = K * P, weight = freqs.map((f) => (f < 50 ? 1 : 2) / f), all = weight.reduce((a, b) => a + b, 0)
  const S = subs.map((i) => { const re = new Float64Array(N), im = new Float64Array(N); m.places.forEach((p, q) => { const l = low(m, p, i); if (l) freqs.forEach((f, k) => { re[k * P + q] = l.re[f]; im[k * P + q] = l.im[f] }) }); return { re, im } })
  const cost = (re: Float64Array, im: Float64Array, tr: Float64Array, ti: Float64Array, g: number) => {
    let dev = 0, level = 0
    for (let k = 0, i = 0; k < K; k++) {
      let a = 0, b = 0
      for (let q = 0; q < P; q++, i++) { const x = re[i] + g * tr[i], y = im[i] + g * ti[i], v = Math.log(x * x + y * y + 1e-30); a += v; b += v * v }
      a /= P; level += weight[k] * a; dev += weight[k] * Math.max(0, b / P - a * a)
    }
    return 4.343 * (Math.sqrt(dev / all) - LOSS * level / all)
  }
  type State = { g: number; t: number }[]               // g with its sign
  const tr = new Float64Array(N), ti = new Float64Array(N)
  const spin = (s: number, ms: number) => freqs.forEach((f, k) => { const c = Math.cos(2 * Math.PI * f * ms / 1000), d = Math.sin(2 * Math.PI * f * ms / 1000); for (let i = k * P; i < k * P + P; i++) { tr[i] = S[s].re[i] * c + S[s].im[i] * d; ti[i] = S[s].im[i] * c - S[s].re[i] * d } })
  // One after the other, again and again until nothing gets better.
  const improve = (from: State, choices: (x: { g: number; t: number }) => { gains: number[]; times: number[] }) => {
    const x = from.map((v) => ({ ...v })), others = [new Float64Array(N), new Float64Array(N)]
    let best = Infinity
    for (let round = 0; round < 8; round++) {
      const was = best
      for (let s = 0; s < x.length; s++) {
        others[0].fill(0); others[1].fill(0)
        x.forEach((v, o) => { if (o !== s) { spin(o, v.t); for (let i = 0; i < N; i++) { others[0][i] += v.g * tr[i]; others[1][i] += v.g * ti[i] } } })
        const { gains, times } = choices(x[s]); best = Infinity
        for (const t of times) { spin(s, t); for (const g of gains) { const c = cost(others[0], others[1], tr, ti, g); if (c < best - 1e-9) { best = c; x[s] = { g, t } } } }
      }
      if (was - best < 0.005) break
    }
    return { x, best }
  }
  const both = (l: number[]) => l.flatMap((d) => [lin(d), -lin(d)]), rough = { gains: both([0, -2, -4, -7, -12]), times: Array.from({ length: 21 }, (_, i) => i * MOST / 20) }
  let seed = 7, top = improve(subs.map(() => ({ g: 1, t: 0 })), () => rough)
  const chance = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  for (let i = 0; i < 4 + 2 * subs.length; i++) {
    await pause()
    const next = improve(subs.map(() => ({ g: rough.gains[Math.floor(chance() * rough.gains.length)], t: chance() * MOST })), () => rough)
    if (next.best < top.best) top = next
  }
  await pause()
  top = improve(top.x, (v) => { const d = 20 * Math.log10(Math.abs(v.g)); return { gains: [-1.5, -1, -0.5, 0, 0.5, 1, 1.5].map((e) => Math.sign(v.g) * lin(Math.max(-12, Math.min(0, d + e)))), times: Array.from({ length: 11 }, (_, i) => Math.max(0, Math.min(MOST, v.t + (i - 5) / 10))) } })
  // Only the differences count: the loudest at 0 dB, the first at 0 ms, and most of them not inverted.
  const loud = Math.max(...top.x.map((v) => Math.abs(v.g))), first = Math.min(...top.x.map((v) => v.t)), flip = top.x.filter((v) => v.g < 0).length > subs.length / 2
  const trims = top.x.map((v) => ({ level: +(20 * Math.log10(Math.abs(v.g) / loud)).toFixed(1), delay: +(v.t - first).toFixed(1), phase: v.g < 0 !== flip }))
  return judge(m, trims, hz).apart < judge(m, [], hz).apart ? trims : subs.map(() => PLAIN)      // never worse than doing nothing
}

// ---------------------------------------------------------------------------
// Everything that /api/speakers needs.
export type Box = { role: Role; channel: number; level: number; distance: number; from: number; cut: number; phase: boolean }      // from: Hz, plays from here on
export type Plan = { boxes: Box[]; crossover: number; subs: ({ channel: number; back: boolean } & Trim)[]; short: number; fits: number; turned: Role[] }      // short: dB that the subwoofers lack. fits: how well they join in, 0 dB is best. turned: seem to be connected the wrong way round
const COMMON = 80, step = (v: number, d: number) => Math.round(v / d) * d
const cutFor = (from: number) => Math.min(200, Math.ceil(from * 1.4 / 10 - 0.01) * 10)               // half an octave above its own lower end

export type Curves = { direct: Average; steady: Average }                                             // of one loudspeaker, over all places
export const curvesOf = (m: Set, i: number, win: Window): Curves | null => { const s = m.places.flatMap((p) => shot(m, p, i) ?? []); return s.length ? { direct: average(s.map((x) => responseOf(x, win))), steady: average(s.map((x) => responseOf(x, STEADY))) } : null }

const PAIRS: [Role, Role][] = [['L', 'R'], ['Ls', 'Rs'], ['Lb', 'Rb'], ['Tl', 'Tr']]
// How alike the direct sound of two is, from 1 to -1 (the same, upside down).
function alike(x: Shot, y: Shot) {
  let most = 0
  const n = Math.round(0.002 * x.rate), a = x.ir.subarray(x.direct - n, x.direct + n), size = (v: Float32Array) => Math.sqrt(v.reduce((s, q) => s + q * q, 0))
  for (let d = -n; d <= n; d++) { const b = y.ir.subarray(y.direct + d - n, y.direct + d + n); let v = 0; for (let i = 0; i < a.length; i++) v += a[i] * b[i]; v /= size(a) * size(b) || 1; if (Math.abs(v) > Math.abs(most)) most = v }
  return most
}

// near: from the first loudspeaker to the microphone in cm; the others follow from what arrives when.
export function plan(m: Set, trims: Trim[], back: boolean[], near: number, win: Window, wanted?: number): Plan {
  const subs = subsOf(m.who), mains = m.who.flatMap((w, i) => (w.role === 'Sub' || m.who.findIndex((x) => x.role === w.role) !== i ? [] : [i])), centre = m.places[0]
  const curves = new Map(mains.flatMap((i) => { const c = curvesOf(m, i, win); return c ? [[i, c] as const] : [] })), first = mains[0]
  const mids = mains.map((i) => mid(curves.get(i)?.direct.db ?? [])), quiet = Math.min(...mids.filter(Number.isFinite)), at = (i: number) => { const s = shot(m, centre, i); return s?.at || s?.lag || 0 }
  const boxes = mains.map((i, k): Box => {
    const c = curves.get(i), from = c ? playsFrom(combine(c.direct, c.steady, 300)) : 20
    return { ...m.who[i], level: Number.isFinite(mids[k]) ? quiet - mids[k] : 0, distance: near + (at(i) - at(first)) * SOUND, from, cut: 0, phase: false }
  })
  // Two of a kind should push at the same time. Others may differ by how they are made.
  const turned = PAIRS.flatMap(([a, b]) => { const [x, y] = [a, b].map((r) => shot(m, centre, m.who.findIndex((w) => w.role === r))); return x && y && alike(x, y) < -0.5 ? [b] : [] })
  const near_ = Math.min(...boxes.map((b) => b.distance))
  if (near_ < 10) for (const b of boxes) b.distance += 10 - near_
  if (!subs.length) return { boxes: boxes.map((b) => ({ ...b, level: step(b.level, 0.1), distance: Math.round(b.distance) })), crossover: COMMON, subs: [], short: 0, fits: 0, turned }

  // Left and right set the common crossover, a smaller one gets its own.
  const front = boxes.filter((b) => b.role === 'L' || b.role === 'R'), hz = wanted ?? Math.max(COMMON, ...front.map((b) => cutFor(b.from)))
  for (const b of boxes) b.cut = Math.max(hz, cutFor(b.from))

  // The level the loudspeakers have on average, and what the subwoofers make of the same signal. A
  // room adds to steady sound what it does not add to the direct one, and the correction takes that out.
  const sum = together(m, trims), some = [...curves.values()], extra = mean(some.map((c) => mid(c.steady.db) - mid(c.direct.db))), [lo] = rangeOf(m, hz)
  const p = sum.map((x) => smooth(x)), bass = mean(FREQS.flatMap((f, i) => (f >= Math.max(lo, 25) && f <= hz ? [dB(mean(p.map((c) => c[i])))] : [])))
  let level = quiet - (bass - extra)

  // When they join in: the whole of both should be heard around the crossover of each.
  const parts = mains.flatMap((i, k) => {
    const cut = boxes[k].cut, HZ = Array.from({ length: 25 }, (_, n) => Math.round(cut * 2 ** ((n - 12) / 24))), over = crossover(cut, true), under = crossover(cut, false)
    return m.places.flatMap((place, q) => {
      const own = low(m, place, i)
      if (!own) return []
      const box = add(make(), own, over, turn((boxes[0].distance - boxes[k].distance) / SOUND, lin(boxes[k].level))), deep = add(make(), sum[q], under, turn(0, lin(level)))
      return [HZ.map((f) => [f, box.re[f], box.im[f], deep.re[f], deep.im[f]])]
    })
  })
  const fit = (ms: number, sign: number) => mean(parts.map((x) => mean(x.map(([f, a, b, c, d]) => {
    const [r, i] = turn(ms / 1000, sign)(f), x = a + c * r - d * i, y = b + c * i + d * r
    return dB((x * x + y * y) / (Math.hypot(a, b) + Math.hypot(c, d)) ** 2)
  }))))
  let best = { ms: 0, sign: 1, fit: -Infinity, score: -Infinity }
  // Waiting long, or turning the polarity, needs a reason.
  const look = (ms: number, sign: number) => { const v = fit(ms, sign), score = v - 0.01 * Math.abs(ms) - (sign < 0 ? 0.1 : 0); if (score > best.score) best = { ms, sign, fit: v, score } }
  for (let ms = -25; ms <= 25; ms += 0.5) { look(ms, 1); look(ms, -1) }
  for (let d = -0.4, { ms, sign } = best; d <= 0.41; d += 0.1) look(ms + d, sign)

  // A subwoofer that is too quiet is waited for by the others; nothing is turned up digitally. The engine
  // shares a signal among n outputs (1 / √n), which is undone here.
  level += 10 * Math.log10(subs.length)
  const down = Math.min(12, Math.max(0, level)), distance = boxes[0].distance - best.ms / 1000 * SOUND, wait = Math.max(0, 10 - distance) / SOUND * 1000
  const all = [...boxes.map((b) => ({ ...b, level: b.level - down })), { role: 'Sub' as Role, channel: m.who[subs[0]].channel, level: level - down, distance: Math.max(10, distance), from: lo, cut: hz, phase: best.sign < 0 }]
  return { boxes: all.map((b) => ({ ...b, level: step(Math.max(-40, Math.min(0, b.level)), 0.1), distance: Math.round(Math.min(2700, b.distance)) })), crossover: hz, short: Math.max(0, level - down), fits: best.fit, turned,
    subs: subs.map((i, k) => ({ channel: m.who[i].channel, back: !!back[k], level: trims[k].level, delay: step(trims[k].delay + wait, 0.1), phase: trims[k].phase })) }
}

// ---------------------------------------------------------------------------
// What arrives at the seats from one loudspeaker together with the subwoofers, as it is set
// up now. For the correction, and to check it. eq: dB is not enough here, so none.
export type Playing = { level: number; distance: number; phase: boolean; cut: number }
export function arriving(m: Set, i: number, box: Playing, sub: (Playing & { trims: Trim[] }) | null, win: Window, places = m.places): Curves | null {
  const use = places.filter((p) => shot(m, p, i))
  if (!use.length) return null
  const far = Math.max(box.distance, sub?.distance ?? 0), wait = (d: number) => (far - d) / SOUND, n = subsOf(m.who).length, all = sub && together({ ...m, places: use }, sub.trims)
  const hp = crossover(box.cut, true), one = (p: string, q: number) => {
    const s = shot(m, p, i)!, x = add(make(), low(m, p, i)!, hp, turn(wait(box.distance), (box.phase ? -1 : 1) * lin(box.level)))
    if (sub && box.cut > 0) add(x, all![q], crossover(box.cut, false), turn(wait(sub.distance), (sub.phase ? -1 : 1) * lin(sub.level) / Math.sqrt(n)))
    const deep = smooth(x), r = responseOf(s, STEADY), raw = smooth(low(m, p, i)!), up = (f: number) => { const [a, b] = hp(f); return dB(a * a + b * b) + box.level }
    // The noise stays what it was, so what is louder now is further above it.
    const db = FREQS.map((f, k) => (k < deep.length ? dB(deep[k]) : r.db[k] + up(f)))
    return { db, snr: FREQS.map((_, k) => (k < deep.length ? Math.max(r.snr[k] + dB(deep[k]) - dB(raw[k]), sub && box.cut > 0 && FREQS[k] < box.cut ? 30 : -99) : r.snr[k])) }
  }
  const direct = average(use.map((p) => responseOf(shot(m, p, i)!, win)))
  return { direct: { ...direct, db: direct.db.map((d) => d + box.level) }, steady: average(use.map(one)) }
}
