// How long a room goes on sounding, and what furniture does about it. No interface and no engine in here.
//
//  1. reverb(): the reverberation time in octaves, from the impulse responses that every measurement
//     keeps. Backward integration (Schroeder; ISO 3382-1 and -2), averaged over loudspeakers and positions,
//     fitted from -5 to -25 dB (T20), or to -15 dB if the noise is too close.
//  2. withThings(): what it becomes with more of something that absorbs (Arau-Puchades 1988: Sabine for each of
//     the three directions of the room, because a rug does nothing for the sound between two walls).
//  3. propose(): how much of what brings a room to where it is good for listening.
//
// The direct sound is left out: a seat is closer to the loudspeakers than ISO 3382-2 wants the microphone
// to be, and the first drop, from the direct sound to that of the room, would look like a dry room.
import { fft, type Shot } from './measure'
import { bounces, type Place, type Room, type Surface } from './placement'
import { area, cornersOf, inside, type Wall, walls } from './roomShape'

export const BANDS = [125, 250, 500, 1000, 2000, 4000]
export type Times = number[]                                 // seconds in each of BANDS, 0: could not be measured
const GRID = 0.001                                           // s, of the averaged decay

// The energy in one octave against time, from a spectrum. Only the bins of the octave are transformed
// back, moved down to 0 Hz: that is its envelope, and it takes next to no time.
function octave(re: Float64Array, im: Float64Array, rate: number, f: number) {
  const n = re.length, edge = (v: number) => { const x = Math.max(0, Math.min(1, 0.5 + v * 4)); return Math.sin(Math.PI / 2 * x) }        // a quarter of an octave wide
  const a = Math.ceil(f * 2 ** -0.63 * n / rate), b = Math.min(n / 2 - 1, Math.floor(f * 2 ** 0.63 * n / rate)), m = 2 ** Math.ceil(Math.log2(2 * (b - a + 1)))
  const x = new Float64Array(m), y = new Float64Array(m)
  for (let k = a; k <= b; k++) { const o = Math.log2(k * rate / n / f), g = edge(o + 0.5) * edge(0.5 - o); x[k - a] = re[k] * g; y[k - a] = im[k] * g }
  fft(x, y, true)
  return { e: x.map((v, i) => v * v + y[i] * y[i]), dt: n / m / rate }
}
const spectrumOf = (x: Float32Array, n: number) => { const re = new Float64Array(n), im = new Float64Array(n); re.set(x); fft(re, im); return [re, im] as const }

// What is left of the energy at each ms after the start, 1 at the start. enough: how far down it can be believed, in dB: 15 above the noise (ISO 3382-2 asks for 10).
type Decay = { left: Float64Array; enough: number }
function decay(e: Float64Array, dt: number, direct: number, length: number, noise: number, f: number): Decay | null {
  const at = (t: number) => Math.round((direct + t) / dt), start = 0.004 + 1.5 / f, from = at(start), wide = Math.max(1, Math.round(0.02 / dt))
  let end = at(length - Math.max(0.01, 2 / f))
  const level = (i: number) => { let s = 0; for (let k = i; k < i + wide; k++) s += e[k]; return s / wide }
  const top = level(from)
  if (!(top > noise * 10)) return null
  // Up to where it is three times the noise.
  for (let i = from; i + wide < end; i++) if (level(i) < 3 * noise) { end = i; break }
  if (end - from < 4) return null
  const sum = new Float64Array(end - from + 1), T = { v: 0 }
  // What comes after the end is added as if it went on like that (Lundeby et al. 1995).
  for (let round = 0; round < 4; round++) {
    const last = Math.max(0, level(Math.max(from, end - wide)) - noise)
    sum[end - from] = T.v ? last * T.v / (6 * Math.LN10) / dt : 0
    for (let i = end - 1; i >= from; i--) sum[i - from] = sum[i - from + 1] + e[i] - noise               // also where it is less than the noise, or the rest would be too much
    const s = slope((t) => sum[Math.min(sum.length - 1, Math.round(t / dt))] / sum[0], (end - from) * dt, 5, 20, dt)
    if (!s) break
    T.v = s
  }
  const left = new Float64Array(Math.floor((end - from) * dt / GRID) + 1)
  for (let i = 0; i < left.length; i++) { const x = i * GRID / dt, k = Math.min(sum.length - 2, Math.floor(x)); left[i] = (sum[k] + (x - k) * (sum[k + 1] - sum[k])) / sum[0] }
  return { left, enough: noise > 0 ? 10 * Math.log10(top / noise) - 15 : 60 }
}
// Seconds for 60 dB, from a straight line through the part between a and b dB below the start. 0: it does not get that far.
function slope(at: (t: number) => number, length: number, a: number, b: number, dt: number): number {
  let n = 0, st = 0, sl = 0, stt = 0, stl = 0, reached = false
  for (let t = 0; t <= length; t += dt) {
    const l = 10 * Math.log10(Math.max(1e-12, at(t)))
    if (l > -a) continue
    if (l < -b) { reached = true; break }
    n++; st += t; sl += l; stt += t * t; stl += t * l
  }
  const k = (n * stl - st * sl) / (n * stt - st * st)
  return n > 3 && reached && k < 0 ? -60 / k : 0
}

const kept = new WeakMap<Shot, (Decay | null)[]>()
function decaysOf(s: Shot): (Decay | null)[] {
  const old = kept.get(s)
  if (old) return old
  const n = 2 ** Math.ceil(Math.log2(s.ir.length + 0.1 * s.rate)), ir = spectrumOf(s.ir, n), quiet = spectrumOf(s.noise.subarray(0, n), n)
  const out = BANDS.map((f) => {
    if (f * 1.5 > s.rate / 2) return null
    const { e, dt } = octave(...ir, s.rate, f), q = octave(...quiet, s.rate, f).e
    let noise = 0; for (const v of q) noise += v
    return decay(e, dt, s.direct / s.rate, (s.ir.length - s.direct) / s.rate, noise * dt * s.rate / Math.max(1, Math.min(n, s.noise.length)), f)
  })
  kept.set(s, out); return out
}

export function reverb(shots: Shot[]): Times {
  const all = shots.map(decaysOf)
  return BANDS.map((_, b) => {
    const good = all.map((d) => d[b]).filter((d): d is Decay => !!d), of = (down: number) => {
      const use = good.filter((d) => d.enough >= down)
      if (!use.length || use.length < good.length / 2) return 0
      const length = Math.min(...use.map((d) => d.left.length)), mean = (t: number) => { const i = Math.min(length - 1, Math.round(t / GRID)); let s = 0; for (const d of use) s += d.left[i]; return s / use.length }
      return slope(mean, (length - 1) * GRID, 5, down, GRID)
    }
    return Math.round((of(25) || of(15)) * 100) / 100
  })
}

// The usual single number: the average of 200 Hz to 4 kHz (EBU Tech 3276). 0: too little is known.
export function middle(t: Times): number { const x = t.slice(1).filter((v) => v > 0); return x.length < 3 ? 0 : x.reduce((s, v) => s + v, 0) / x.length }
// Where it is good for listening. EBU Tech 3276: 0.2 to 0.4 s, and the bass may take longer: 0.3 s more at 63 Hz, 0.05 s from 200 Hz on.
export const SHORT = 0.2, LONG = 0.4
export const MOST = BANDS.map((f) => (f >= 200 ? LONG : LONG + 0.05 + 0.25 * Math.log(200 / f) / Math.log(200 / 63)))
export type Verdict = 'long' | 'booms' | 'dry' | 'good' | 'unknown'
export function verdict(t: Times): Verdict {
  const m = middle(t)
  return !m ? 'unknown' : m > LONG + 0.02 ? 'long' : t[0] > MOST[0] + 0.02 ? 'booms' : m < SHORT ? 'dry' : 'good'
}

// ---- furniture ----
export const volume = (r: Room) => area(cornersOf(r)) * r.height / 1e6                                  // m3
export type Kind = 'rug' | 'curtain' | 'sofa' | 'shelf' | 'absorber' | 'panel'
export type Amounts = Partial<Record<Kind, number>>          // m2: of floor for rug and sofa, else of wall
// soak: the part of the sound that 1 m2 takes away, in each of BANDS. step, most: m2. price: how much rather something else.
// against: the reflections it weakens where it goes.
export type Thing = { kind: Kind; name: string; where: string; soak: number[]; step: number; most: number; price: number; against: Surface[]
  axes: [number, number, number] }                           // how it is shared out: on the walls beside you, on those in front and behind, on floor and ceiling
export const THINGS: Thing[] = [
  // Heavy carpet on a foam or felt underlay, 1.35 kg/m2.
  { kind: 'rug', name: 'Thick rug', where: 'In front of you, on a felt underlay', soak: [0.08, 0.24, 0.57, 0.69, 0.71, 0.73], step: 2, most: 12, price: 1, against: ['floor'], axes: [0, 0, 1] },
  // 475 g/m2, in folds.
  { kind: 'curtain', name: 'Heavy curtain', where: 'In deep folds, behind the loudspeakers or at a window', soak: [0.07, 0.31, 0.49, 0.75, 0.7, 0.6], step: 2, most: 12, price: 1, against: ['front'], axes: [0, 1, 0] },
  // Upholstered seats with a cloth cover, nobody on them.
  { kind: 'sofa', name: 'Sofa or armchairs', where: 'With a cloth cover, leather does less', soak: [0.44, 0.6, 0.77, 0.89, 0.82, 0.7], step: 2, most: 4, price: 1.3, against: [], axes: [0.33, 0.33, 0.34] },
  // Two tables differ a lot, of which this is the lower value in each band.
  { kind: 'shelf', name: 'Full bookshelf', where: 'Behind you. A rough value', soak: [0.15, 0.2, 0.25, 0.3, 0.3, 0.2], step: 2, most: 8, price: 1, against: ['back'], axes: [0, 1, 0] },
  // Mineral wool, 45 to 60 kg/m3, 10 cm, flat on the wall: ISO 354.
  { kind: 'absorber', name: 'Absorbers, 10 cm thick', where: 'Beside you, where the loudspeakers reflect', soak: [0.65, 1, 1, 1, 1, 1], step: 1, most: 8, price: 3, against: ['left', 'right'], axes: [1, 0, 0] },
  // Thin plywood with air behind it.
  { kind: 'panel', name: 'Thin wood panels', where: 'In the corners, with air behind. For the bass', soak: [0.42, 0.21, 0.1, 0.08, 0.06, 0.06], step: 2, most: 10, price: 1.5, against: [], axes: [0.5, 0.5, 0] },
]
// The surfaces across each direction, m2.
function sizes(r: Room): [number, number, number] {
  const h = r.height / 1e4, w = walls(r)
  return [w.reduce((s, q) => s + Math.abs(q.b[1] - q.a[1]), 0) * h, w.reduce((s, q) => s + Math.abs(q.b[0] - q.a[0]), 0) * h, 2 * area(cornersOf(r)) / 1e4]
}
// What is there already counts as spread over all surfaces alike; how it really is cannot be measured this way.
export function withThings(t: Times, r: Room, a: Amounts): Times {
  const v = 0.161 * volume(r), S = sizes(r), all = S[0] + S[1] + S[2]
  return t.map((x, b) => {
    if (!(x > 0)) return 0
    const now = v / x / all
    return x * S.reduce((p, s, i) => p * (now / (now + THINGS.reduce((q, y) => q + (a[y.kind] ?? 0) * y.soak[b] * y.axes[i], 0) / s)) ** (s / all), 1)
  })
}
// Not more than fits.
export const most = (q: Thing, r: Room) => Math.max(q.step, Math.floor(Math.min(q.most, area(cornersOf(r)) / 1e4 * (q.kind === 'rug' ? 0.4 : q.kind === 'sofa' ? 0.2 : 0.5)) / q.step) * q.step)

// A little more or less of whatever helps most, until nothing does. All octaves should end up alike. Rather some of several
// things than much of one: that is easier to live with, and the calculation holds only if it is spread over the room.
// bounce: surfaces that reflect too much at the seat, so that something there does two jobs.
export function propose(t: Times, r: Room, bounce: Surface[] = []): Amounts {
  const what = verdict(t)
  if (what !== 'long' && what !== 'booms') return {}
  const wrong = (a: Amounts) => {
    const x = withThings(t, r, a), m = middle(x)
    return x.reduce((s, c, b) => (c ? s + (Math.max(0, c - (MOST[b] - 0.03)) / 0.1) ** 2 + (Math.max(0, SHORT + 0.05 - c) / 0.05) ** 2 + (Math.max(0, Math.abs(c - m) - (b ? 0.05 : MOST[0] - LONG)) / 0.1) ** 2 : s), 0)
      + THINGS.reduce((s, q) => { const n = a[q.kind] ?? 0; return n ? s + (0.05 + 0.5 * (n / most(q, r)) ** 2) * q.price * (q.against.some((x) => bounce.includes(x)) ? 0.6 : 1) : s }, 0)
  }
  let a: Amounts = {}, best = wrong(a)
  for (let round = 0; round < 60; round++) {
    let next: Amounts | null = null
    for (const q of THINGS) for (const d of [q.step, -q.step]) {
      const n = (a[q.kind] ?? 0) + d
      if (n < 0 || n > most(q, r)) continue
      const x = { ...a, [q.kind]: n }, w = wrong(x)
      if (w < best - 1e-6) { best = w; next = x }
    }
    if (!next) break
    a = next
  }
  return Object.fromEntries(Object.entries(a).filter(([, n]) => n > 0))
}

// ---- where it goes, for the drawing ----
export type Spot = { kind: Kind; x: number; y: number; w: number; h: number; at?: [number, number] }      // cm, x and y: the middle. at: where its number goes
export function spotsOf(r: Room, p: Place, a: Amounts): Spot[] {
  const c = cornersOf(r), out: Spot[] = [], mid = p.left + p.base / 2, ear = p.wall + p.seat, thick = 10
  const fitsIn = (s: Spot) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].every(([i, k]) => inside(c, s.x + i * (s.w / 2 - 1), s.y + k * (s.h / 2 - 1)))
  // Smaller until it is inside the room.
  const put = (s: Spot) => { for (let k = 1; k > 0.2; k -= 0.05) { const q = { ...s, w: s.w * (s.w > thick ? k : 1), h: s.h * (s.h > thick ? k : 1) }; if (fitsIn(q)) { out.push(q); return } } }
  // The rug may lie under something, nothing else may.
  const free = (s: Spot) => out.every((q) => q.kind === 'rug' || Math.abs(q.x - s.x) >= (q.w + s.w) / 2 || Math.abs(q.y - s.y) >= (q.h + s.h) / 2)
  // At a wall, on the inside of the room, as close to a point as it gets.
  const beside = (kind: Kind, w: Wall, x: number, y: number, size: number, deep: number): Spot => {
    const long = Math.min(size, w.size - 10), lo = Math.min(...(w.across ? [w.a[0], w.b[0]] : [w.a[1], w.b[1]])), hi = lo + w.size, keep = (v: number) => Math.max(lo + long / 2, Math.min(hi - long / 2, v))
    const inwards = w.across ? (w.b[0] > w.a[0] ? 1 : -1) : w.b[1] > w.a[1] ? -1 : 1, off = inwards * (deep / 2 + 3)
    return w.across ? { kind, x: keep(x), y: w.a[1] + off, w: long, h: deep } : { kind, x: w.a[0] + off, y: keep(y), w: deep, h: long }
  }
  // The nearest wall. If something is there: further along it, or at the next one that is long enough.
  const along = (kind: Kind, x: number, y: number, size: number, deep = thick) => {
    const far = (w: Wall) => (w.across ? Math.abs(y - w.a[1]) + Math.max(0, Math.min(w.a[0], w.b[0]) - x, x - Math.max(w.a[0], w.b[0])) : Math.abs(x - w.a[0]) + Math.max(0, Math.min(w.a[1], w.b[1]) - y, y - Math.max(w.a[1], w.b[1])))
    const near = walls(r).filter((w) => w.straight).sort((a, b) => far(a) - far(b)), by = [0, 20, -20, 40, -40, 70, -70, 100, -100, 140, -140]
    const at = near.filter((w, i) => !i || w.size > size + 10).flatMap((w) => by.map((d) => beside(kind, w, x + d, y + d, size, deep))), s = at.find((q) => fitsIn(q) && free(q)) ?? at[0]
    if (s) put(s)
  }
  const cm = (k: Kind) => (a[k] ?? 0) * 1e4                  // cm2
  if (cm('rug')) { const w = Math.sqrt(1.5 * cm('rug')); put({ kind: 'rug', x: mid, y: p.wall + 0.55 * p.seat, w, h: w / 1.5 }); const q = out[out.length - 1]; if (q) q.at = [q.x - q.w / 2 + 16, q.y - q.h / 2 + 16] }
  // At the seat up to a width of 2.2 m, the rest is an armchair on each side.
  if (cm('sofa')) { const w = Math.min(220, cm('sofa') / 90), more = (cm('sofa') / 90 - w) / 2; put({ kind: 'sofa', x: mid, y: ear + 10, w, h: 90 }); const q = out[out.length - 1]; if (q?.kind === 'sofa') q.at = [q.x + q.w / 2 - 18, q.y]
    if (more > 40) for (const i of [-1, 1]) put({ kind: 'sofa', x: mid + i * (w / 2 + 60), y: ear - 60, w: 85, h: Math.min(90, more) }) }
  const reflected = (s: Surface) => { const b = [0, 1].flatMap((side) => bounces(r, p, side).filter((x) => x.surface === s)).sort((x, y) => x.ms - y.ms)[0]; return b ? [b.at[1] * 100, b.at[0] * 100] as const : null }
  if (cm('absorber')) for (const s of ['left', 'right'] as const) { const q = reflected(s); if (q) along('absorber', q[0], q[1], cm('absorber') / 2 / 150) }       // 1.5 m high
  if (cm('curtain')) along('curtain', mid, p.wall - 20, cm('curtain') / Math.min(240, r.height - 10), 14)
  if (cm('shelf')) { const q = reflected('back'); along('shelf', q ? q[0] : mid, q ? q[1] : r.length, cm('shelf') / 200, 30) }                                      // 2 m high
  // Four of them, upright in the corners that point outwards, at either wall of each.
  if (cm('panel')) {
    const at = c.filter(([x, y]) => [[1, 1], [1, -1], [-1, 1], [-1, -1]].filter(([i, k]) => inside(c, x + i, y + k)).length < 3).map(([x, y]) => walls(r).filter((w) => w.straight && [w.a, w.b].some((q) => q[0] === x && q[1] === y)).map((w) => beside('panel', w, x, y, cm('panel') / 4 / Math.min(240, r.height - 10), thick)))
    const before = out.length
    for (const both of [...at, ...at]) { const s = both.find((q) => fitsIn(q) && free(q)); if (s && out.length < before + 4) put(s) }
    if (out.length === before && at[0]?.[0]) put(at[0][0])
  }
  return out
}
