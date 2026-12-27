// From a recorded sweep to a correction. No interface and no engine in here.
//
//  1. deconvolve(): exponential sweep (Farina) divided out in the frequency
//     domain. Harmonic distortion ends up ahead of the impulse response and is
//     cut off with it. The reference is stretched by the measured clock ratio.
//  2. response(): window that depends on frequency. Reflections after `gateMs`
//     are left out, but never less than `cycles` periods are kept, because a
//     short window has no resolution in the bass.
//  3. average(): power average over the positions, and how much they disagree.
//  4. combine(): below a split frequency modes of the room decide what is heard,
//     and they take long to build up: there the whole recording counts (steady
//     state). Above, the direct sound of the loudspeaker counts.
//  5. design(): all filters are fitted together (Levenberg-Marquardt) to the
//     target. Narrow dips are left alone: they are cancellations, which move
//     with the head and swallow any boost. Nothing is boosted below or above
//     what the loudspeaker can play. Two stages: 'room' evens out the bass below
//     the split, 'speaker' does the target curve everywhere and corrects the
//     loudspeaker above, but only its broad errors. Together they give the target; each also works alone.
import { AutoEqFilter, AutoEqModel } from './autoeq'
import { computeCoeffs, FilterType, magnitudeDb, typeToInt } from './dsp'
import { peakDb } from './loudspeakers'

export type Sweep = { inRate: number; ratio: number; f1: number; f2: number; seconds: number; levelDb: number; thenAt?: number; starts?: number[] }     // when each loudspeaker starts, from the first one on. thenAt: the second one, if there are two
export type Shot = {
  rate: number
  ir: Float32Array; direct: number       // direct sound at this sample; 1.0 = full scale in and out
  noise: Float32Array                    // a stretch without signal, in the same units
  peak: number                           // highest sample of the recording
  snrDb: number; distortion: number      // 300 Hz to 3 kHz, 30 to 80 Hz for a subwoofer; 0.01 = 1 %
  at: number                             // seconds until it arrived. Includes the latency, so it only compares loudspeakers in one recording. 0: not known
  lag: number                            // the same for the sample `direct`: where `ir` lies in time, to add up several. 0: not known
}

export const PPO = 48
export const FREQS = Array.from({ length: Math.floor(Math.log2(1000) * PPO) + 1 }, (_, i) => 20 * 2 ** (i / PPO))
const mean = (a: ArrayLike<number>) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s / Math.max(1, a.length) }
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
const pow2 = (n: number) => 2 ** Math.ceil(Math.log2(n))
const db = (power: number) => 10 * Math.log10(Math.max(power, 1e-30))
const MID = FREQS.map((f, i) => (f >= 300 && f <= 3000 ? i : -1)).filter((i) => i >= 0)
const LOW = FREQS.map((f, i) => (f >= 30 && f <= 80 ? i : -1)).filter((i) => i >= 0)      // where every subwoofer plays
export const mid = (c: number[]) => mean(MID.map((i) => c[i]))

// In place, length a power of two. The inverse is not scaled.
export function fft(re: Float64Array, im: Float64Array, inverse = false) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t }
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), a = (inverse ? 2 : -2) * Math.PI / n
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(a * i); sin[i] = Math.sin(a * i) }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len
    for (let i = 0; i < n; i += len) for (let k = 0, w = 0; k < half; k++, w += step) {
      const p = i + k, q = p + half, xr = re[q] * cos[w] - im[q] * sin[w], xi = re[q] * sin[w] + im[q] * cos[w]
      re[q] = re[p] - xr; im[q] = im[p] - xi; re[p] += xr; im[p] += xi
    }
  }
}

// The same formula as engine/Source/MeasureTool.cpp, at full level.
export function sweepAt(t: number, { f1, f2, seconds: T }: Sweep) {
  if (t < 0 || t >= T) return 0
  const L = T / Math.log(f2 / f1), fade = Math.min(1, t / 0.05, (T - t) / 0.01)
  return (0.5 - 0.5 * Math.cos(Math.PI * fade)) * Math.sin(2 * Math.PI * f1 * L * Math.expm1(t / L))
}

const PRE = 0.05, POST = 0.6             // seconds kept around the direct sound

// One shot for each loudspeaker in the recording. More than two of them overlap, but their
// impulse responses lie apart (engine/Source/MeasureTool.h). subs: which are subwoofers.
export function deconvolve(y: Float32Array, s: Sweep, subs: boolean[] = []): Shot[] {
  const fs = s.inRate, len = Math.ceil(s.seconds * fs * s.ratio), n = pow2(y.length + len)
  const yr = new Float64Array(n), yi = new Float64Array(n), xr = new Float64Array(n), xi = new Float64Array(n)
  let peak = 0
  for (let i = 0; i < y.length; i++) { yr[i] = y[i]; peak = Math.max(peak, Math.abs(y[i])) }
  for (let i = 0; i < len; i++) xr[i] = sweepAt(i / (fs * s.ratio), s)
  fft(yr, yi); fft(xr, xi)
  const gain = 10 ** (-s.levelDb / 20) / n
  const edge = (f: number) => {                              // nothing outside the range of the sweep
    const v = Math.min(1, Math.log(f / s.f1) / Math.log(1.25), Math.log(s.f2 / f) / Math.log(1.06))
    return v > 0 ? 0.5 - 0.5 * Math.cos(Math.PI * v) : 0
  }
  for (let k = 0; k < n; k++) {
    const g = edge(Math.min(k, n - k) * fs / n) * gain
    const d = xr[k] * xr[k] + xi[k] * xi[k], a = yr[k], b = yi[k]
    yr[k] = g ? g * (a * xr[k] + b * xi[k]) / d : 0
    yi[k] = g ? g * (b * xr[k] - a * xi[k]) / d : 0
  }
  fft(yr, yi, true)                                          // yr is the impulse response now, or one after the other

  // Where the loudest arrives; the others lie exactly as far away as they started later, give or take a few metres.
  const later = (s.starts ?? [0, ...(s.thenAt ? [s.thenAt] : [])]).map((t) => t * fs * s.ratio), many = later.length > 1
  let near = 0, most = -1
  for (let i = 0, end = Math.min(y.length, many ? Math.round(0.6 * fs + 0.6 * later[1]) : y.length); i < end; i++) {
    let v = 0
    for (const d of later) v = Math.max(v, Math.abs(yr[i + Math.round(d)]))
    if (v > most) { most = v; near = i }
  }
  // A reflection can be higher than the direct sound: take the first strong peak.
  const arrival = (from: number, to: number) => {
    let top = from
    for (let i = from; i < to; i++) if (Math.abs(yr[i]) > Math.abs(yr[top])) top = i
    let direct = Math.max(0, top - Math.round(0.05 * fs))
    while (Math.abs(yr[direct]) < 0.4 * Math.abs(yr[top])) direct++
    for (let i = direct, end = direct + Math.round(0.0005 * fs); i < end; i++) if (Math.abs(yr[i]) > Math.abs(yr[direct])) direct = i
    return direct
  }
  const width = Math.round((later.length > 2 ? 0.05 : 0.03) * fs)
  const starts = many ? later.map((d) => arrival(Math.max(0, near + Math.round(d) - width), near + Math.round(d) + width)) : [arrival(0, y.length)]
  // Between two samples, by how well the beginning of another one fits on that of the first.
  const shift = (i: number) => {
    const a = starts[0], b = starts[i], pre = Math.round(0.001 * fs), post = Math.round(0.0015 * fs)
    const fit = (d: number) => { let v = 0; for (let i = -pre; i <= post; i++) v += yr[a + i] * yr[b + i + d] * Math.cos(Math.PI / 2 * i / (i < 0 ? pre + 1 : post + 1)) ** 2; return Math.abs(v) }      // it can be connected the wrong way round
    let best = 0
    for (let d = -pre; d <= pre; d++) if (fit(d) > fit(best)) best = d
    const l = fit(best - 1), m = fit(best), r = fit(best + 1)
    return b + best + (l + r < 2 * m ? 0.5 * (l - r) / (l - 2 * m + r) : 0) - a - later[i]
  }
  const at = starts.map((_, i) => (starts[0] + (i ? (subs[i] ? starts[i] - later[i] - starts[0] : shift(i)) : 0)) / (fs * s.ratio))

  return starts.map((direct, i) => {
    const cut = (from: number, to: number) => {
      const out = new Float32Array(Math.round((to - from) * fs)), k = direct + Math.round(from * fs)
      for (let j = 0; j < out.length; j++) out[j] = yr[(k + j + n) % n]
      return out
    }
    const last = later.length > 2 ? later[later.length - 1] - later[i] : 0        // behind the others come the harmonics of the next one
    const ir = cut(-PRE, POST), noise = cut(1.0 + last / fs, 1.4 + last / fs)

    // The k-th harmonic of f sits L ln k ahead, at the frequency k f.
    const L = s.seconds * s.ratio / Math.log(s.f2 / s.f1)
    const band = subs[i] ? LOW : MID, before = subs[i] ? 0.05 : 0.02, after = subs[i] ? 0.3 : 0.1
    const power = (x: Float32Array, factor = 1) => {
      const p = spectrum(x, fs)
      return mean(band.map((m) => p(FREQS[m] * factor, 1 / 6)))
    }
    const short = (from: number) => cut(from - before, from < 0 ? Math.min(from + after, -0.02) : after)      // of the harmonics nothing of the sound itself
    const main = power(short(0)), floor = power(noise.subarray(0, Math.round((before + after) * fs)))
    const harmonics = [2, 3].reduce((sum, k) => sum + Math.max(0, power(short(-L * Math.log(k)), k) - floor), 0)
    return { rate: fs, ir, direct: Math.round(PRE * fs), noise, peak, snrDb: db(main / Math.max(floor, 1e-30)), distortion: Math.sqrt(harmonics / main), at: at[i], lag: (direct - later[i]) / (fs * s.ratio) }
  })
}

// Power spectrum of x, as a function that averages over a part of an octave.
function spectrum(x: ArrayLike<number>, fs: number) {
  const n = Math.max(16384, pow2(x.length)), re = new Float64Array(n), im = new Float64Array(n)
  for (let i = 0; i < x.length; i++) re[i] = x[i]
  fft(re, im)
  const sum = new Float64Array(n / 2 + 1)                     // running integral, linear between the bins
  for (let k = 0; k < n / 2; k++) sum[k + 1] = sum[k] + re[k] * re[k] + im[k] * im[k]
  const upTo = (f: number) => { const p = clamp(f * n / fs + 0.5, 0, n / 2 - 1), k = Math.floor(p); return sum[k] + (p - k) * (sum[k + 1] - sum[k]) }
  return (f: number, octaves: number) => {
    const half = Math.max(f * (2 ** (octaves / 2) - 1), 0.5 * fs / n)
    return (upTo(f + half) - upTo(f - half)) / (2 * half * n / fs)
  }
}

export type Window = { gateMs: number; cycles: number }
const MAX_WINDOW = 0.5
export const windowAt = (f: number, w: Window) => Math.min(MAX_WINDOW, Math.max(w.gateMs / 1000, w.cycles / f))
const smoothing = (f: number) => 1 / 24 + (1 / 6 - 1 / 24) * clamp(Math.log(f / 100) / Math.log(30), 0, 1)

// Level in dB at FREQS, and how far it is above the noise.
export function response(s: Shot, w: Window): { db: number[]; snr: number[] } {
  const lengths: number[] = []
  const shortest = windowAt(20000, w), longest = windowAt(20, w)
  for (let l = shortest; l < longest; l *= Math.SQRT2) lengths.push(l)
  lengths.push(longest)
  const spectra = lengths.map((l) => {
    const left = Math.min(clamp(l / 4, 0.001, 0.02) * s.rate, s.direct), right = Math.min(l * s.rate, s.ir.length - s.direct)
    const x = new Float64Array(Math.ceil(left + right))
    const win = (i: number) => {
      const t = i - left
      const v = t < 0 ? 1 + t / left : t < right / 2 ? 1 : 2 - 2 * t / right
      return 0.5 - 0.5 * Math.cos(Math.PI * clamp(v, 0, 1))
    }
    const at = s.direct - Math.round(left), noise = new Float64Array(x.length)
    for (let i = 0; i < x.length; i++) { x[i] = s.ir[at + i] * win(i); noise[i] = s.noise[i % s.noise.length] * win(i) }
    return [spectrum(x, s.rate), spectrum(noise, s.rate)]
  })
  const out = { db: [] as number[], snr: [] as number[] }
  for (const f of FREQS) {
    const l = windowAt(f, w), bw = smoothing(f)
    let k = lengths.findIndex((v) => v >= l * 0.9999); if (k < 0) k = lengths.length - 1
    const j = Math.max(0, k - 1), part = k === j ? 0 : Math.log(l / lengths[j]) / Math.log(lengths[k] / lengths[j])
    const level = (i: 0 | 1) => (1 - part) * db(spectra[j][i](f, bw)) + part * db(spectra[k][i](f, bw))
    const v = level(0)
    out.db.push(v); out.snr.push(v - level(1))
  }
  return out
}

// It is needed again for every change of the target, but changes only with the window.
const responses = new WeakMap<Shot, { steady?: ReturnType<typeof response>; key: string; r?: ReturnType<typeof response> }>()
export const responseOf = (s: Shot, w: Window) => {
  const c = responses.get(s) ?? { key: '' }, key = `${w.gateMs},${w.cycles}`
  responses.set(s, c)
  if (w === STEADY) return (c.steady ??= response(s, w))
  if (c.key !== key) { c.key = key; c.r = response(s, w) }
  return c.r!
}

// Microphone calibration: lines with a frequency and the level the microphone
// adds there. Returns that level at FREQS.
export function parseCalibration(text: string): number[] {
  const p: [number, number][] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([\d.]+(?:e[+-]?\d+)?)[\s,;]+([-+]?[\d.]+(?:e[+-]?\d+)?)(?=[\s,;]|$)/i.exec(line)
    if (m && +m[1] > 0 && isFinite(+m[2])) p.push([+m[1], +m[2]])
  }
  p.sort((a, b) => a[0] - b[0])
  if (p.length < 3 || p[0][0] > 200 || p[p.length - 1][0] < 5000 || p.some(([, d]) => Math.abs(d) > 40)) throw new Error('This is not a calibration file for a microphone.')
  return FREQS.map((f) => {
    const k = p.findIndex(([x]) => x >= f)
    if (k <= 0) return k < 0 ? p[p.length - 1][1] : p[0][1]
    const [a, b] = [p[k - 1], p[k]]
    return a[1] + (b[1] - a[1]) * Math.log(f / a[0]) / Math.log(b[0] / a[0])
  })
}

export type Average = { db: number[]; spread: number[]; snr: number[] }

// Positions differ in distance, so each is first brought to the same level.
// The result keeps the mean level, to compare one loudspeaker with another.
export function average(curves: { db: number[]; snr: number[] }[]): Average {
  const levels = curves.map((c) => mid(c.db)), level = mean(levels)
  const at = FREQS.map((_, i) => curves.map((c, k) => c.db[i] - levels[k]))
  return {
    db: at.map((v) => level + db(mean(v.map((d) => 10 ** (d / 10))))),
    spread: at.map((v) => { const m = mean(v); return v.length < 2 ? 0 : Math.sqrt(v.reduce((s, d) => s + (d - m) ** 2, 0) / (v.length - 1)) }),
    snr: FREQS.map((_, i) => Math.min(...curves.map((c) => c.snr[i]))),
  }
}

// How much the room decides: 1 below the split, 0 above, an octave in between. 20 Hz: nothing is left to it.
export const roomShare = (f: number, split: number) => (split <= FREQS[0] ? 0 : 0.5 - 0.5 * Math.cos(Math.PI * clamp(0.5 - Math.log2(f / split), 0, 1)))
export const STEADY: Window = { gateMs: MAX_WINDOW * 1000, cycles: 0 }

// Reflected sound makes the steady state louder than the direct sound. The two are
// joined where they meet, over the two octaves above the split.
export function combine(direct: Average, steady: Average, split: number): Average {
  const near = FREQS.map((f, i) => (f >= split && f <= 4 * split ? i : -1)).filter((i) => i >= 0)
  const shift = mean(near.map((i) => direct.db[i] - steady.db[i]))
  const mix = (a: number[], b: number[], add = 0) => FREQS.map((f, i) => { const r = roomShare(f, split); return r * (a[i] + add) + (1 - r) * b[i] })
  return { db: mix(steady.db, direct.db, shift), spread: mix(steady.spread, direct.spread), snr: mix(steady.snr, direct.snr) }
}

export type Target = { slope: number; bass: number }        // dB per octave, and dB more below about 100 Hz
export const targetDb = (f: number, t: Target) => t.slope * Math.log2(f / 1000) + t.bass / (1 + (f / 110) ** 2)

export type Options = { target: Target; maxBoost: number; bands: number; rate: number; from?: number; to?: number; split?: number; stage?: 'speaker' | 'room' }
export type Design = {
  filters: AutoEqFilter[]; pre: number
  offset: number                         // level of the target
  range: [number, number]                // corrected from here to there
  limited: [number, number] | null       // more boost was needed here than allowed
  eq: number[]                           // at FREQS
  before: number; after: number          // rms distance from the target within the range, in dB
}

const smooth = (c: number[], octaves: number) => {
  const h = Math.round(octaves * PPO / 2), sum = [0]
  for (const v of c) sum.push(sum[sum.length - 1] + v)
  return c.map((_, i) => { const a = Math.max(0, i - h), b = Math.min(c.length, i + h + 1); return (sum[b] - sum[a]) / (b - a) })
}

// An octave wide up to 500 Hz, a third above 4 kHz. In the lower mids the floor and
// the desk reflect within a few ms, too early for any window: the ripple they make
// is not the loudspeaker, and on average over an octave it is gone.
const broad = (c: number[]) => c.map((_, i) => {
  const h = Math.round((1 - 2 / 3 * clamp(Math.log(FREQS[i] / 500) / Math.log(8), 0, 1)) * PPO / 2)
  let sum = 0, n = 0
  for (let k = Math.max(0, i - 2 * h); k <= Math.min(c.length - 1, i + 2 * h); k++) { const g = Math.exp(-2 * ((k - i) / h) ** 2); sum += g * c[k]; n += g }
  return sum / n
})

// Removes everything that rises for less than 2 h + 1 points: here dips narrower than a
// third of an octave, or half of one for the room, where they are cancellations.
const opening = (c: number[], h: number) => {
  const slide = (x: number[], pick: (...v: number[]) => number) => x.map((_, i) => pick(...x.slice(Math.max(0, i - h), i + h + 1)))
  return slide(slide(c, Math.min), Math.max)
}

// What a loudspeaker can play: how far it reaches down (dir -1) or up from the middle before it is `drop` dB lower.
const reachOf = (a: Average) => {
  const wide = smooth(a.db, 1 / 3), usual = mean(MID.map((i) => wide[i]))
  const fine = (i: number, drop: number) => wide[i] > usual - drop && a.snr[i] > 12
  // A dip, as rooms make them, is not the end: up to an octave, if a third of an octave follows that is fine again.
  return (from: number, dir: number, drop: number) => {
    let end = from, run = 0
    for (let i = from; i >= 0 && i < FREQS.length && Math.abs(i - end) <= PPO + run; i += dir) {
      run = fine(i, drop) ? run + 1 : 0
      if (run && (Math.abs(i - end) === 1 || run >= PPO / 3)) end = i
    }
    return end
  }
}
export const playsFrom = (a: Average) => FREQS[reachOf(a)(MID[0], -1, 8)]

const MIN_CUT = -15
const maxQ = (f: number) => 8 - 4 * clamp(Math.log(f / 200) / Math.log(10), 0, 1)     // finer than the smoothing makes no sense
type Fit = { type: FilterType; p: [number, number, number] }                         // log2 f, gain, log2 Q

export function design(measured: Average, o: Options): Design {
  const room = o.stage === 'room', split = (o.split ?? 0) > FREQS[0] ? o.split! : 0, share = FREQS.map((f) => (split ? roomShare(f, split) : 0))
  const level = (t: Target, c: number[]) => {                // of the target; rather cut than boost
    const x = MID.filter((i) => FREQS[i] >= split * Math.SQRT2).map((i) => c[i] - targetDb(FREQS[i], t)).sort((p, q) => p - q)
    return x[Math.floor(x.length * 0.4)]
  }
  // Each stage takes for granted what the other one does.
  const even = level({ slope: 0, bass: 0 }, measured.db), target = room ? { slope: 0, bass: 0 } : o.target
  const without = (c: number[]) => c.map((v, i) => v + (even - v) * share[i])
  const a: Average = room || !split ? measured : { snr: measured.snr, db: without(broad(without(measured.db))), spread: measured.spread.map((v, i) => v * (1 - share[i])) }
  // What the loudspeaker can play, whatever the target, and what was heard above the noise.
  const reach = reachOf(measured)
  const at = (f: number) => Math.round(Math.log2(f / 20) * PPO)
  const lo = Math.max(reach(MID[0], -1, 8), at(o.from ?? 20)), hi = Math.min(reach(MID[MID.length - 1], 1, 10), at(o.to ?? 20000), room ? at(split * Math.SQRT2) : FREQS.length)

  // Nothing for the room to do where the loudspeaker does not play.
  if (lo >= hi) return { filters: [], pre: 0, eq: FREQS.map(() => 0), offset: even, before: 0, after: 0, range: [FREQS[clamp(lo, 0, FREQS.length - 1)], FREQS[clamp(lo, 0, FREQS.length - 1)]], limited: null }

  // The change we want. Less of it where the positions disagree.
  const grid = FREQS.map((_, i) => i).filter((i) => i % 4 === 0)
  const inside = grid.map((i) => i >= lo && i <= hi)
  const limited: number[] = []
  const want = (offset: number) => {
    const d = a.db.map((v, i) => (i < lo || i > hi ? 0 : (targetDb(FREQS[i], target) + offset - v) * (room ? share[i] : 1)))
    const s = opening(d, Math.round(PPO / (room ? 4 : 6)))
    s.forEach((v, i) => { if (v > o.maxBoost + 1) limited.push(FREQS[i]) })
    const goal = grid.map((i, k) => (inside[k] ? (d[i] > 0 ? clamp(s[i], 0, o.maxBoost) : Math.max(d[i], MIN_CUT)) / (1 + (a.spread[i] / 5) ** 2) * clamp((a.snr[i] - 6) / 12, 0, 1) : 0))
    // Beyond the ends the change fades to nothing within half an octave: a boost there would only cost headroom and excursion.
    const first = inside.indexOf(true), last = inside.lastIndexOf(true), fade = grid.length / Math.log2(1000) / 2
    return goal.map((v, k) => (k < first ? goal[first] * Math.max(0, 1 - (first - k) / fade) : k > last ? goal[last] * Math.max(0, 1 - (k - last) / fade) : v))
  }
  const offset = room ? even : level(target, a.db)
  const goal = want(offset), weight = inside.map(() => 1)

  const f = grid.map((i) => FREQS[i])
  const curve = (b: Fit) => { const c = computeCoeffs(b.type, 2 ** b.p[0], b.p[1], 2 ** b.p[2], o.rate); return f.map((x) => magnitudeDb(c, x, o.rate)) }
  const limit = (b: Fit): Fit => {
    const u = clamp(b.p[0], Math.log2(FREQS[lo]), Math.log2(FREQS[hi])), shelf = b.type !== 'peaking'
    return { type: b.type, p: [u, clamp(b.p[1], MIN_CUT, o.maxBoost), clamp(b.p[2], shelf ? -1.3 : -1, shelf ? 0 : Math.log2(room ? (b.p[1] > 0 ? 2 : 10) : split ? 3 : maxQ(2 ** u)))] }
  }
  // Large filters that cancel each other cost a little.
  const COST = 0.03
  const errorOf = (bands: Fit[], curves: number[][]) => {
    const r = goal.map((g, k) => weight[k] * (curves.reduce((s, c) => s + c[k], 0) - g))
    for (const b of bands) r.push(COST * b.p[1])
    return r
  }
  const total = (r: number[]) => r.reduce((s, v) => s + v * v, 0)

  const fit = (start: Fit[], rounds: number) => {
    let bands = start.map(limit), curves = bands.map(curve), r = errorOf(bands, curves), e = total(r), damp = 1e-2
    const n = bands.length * 3
    for (let round = 0; round < rounds; round++) {
      const J = bands.flatMap((b, m) => b.p.map((v, j) => {
        const h = 1e-3, p = [...b.p] as Fit['p']; p[j] = v + h
        const c = curve({ type: b.type, p }), d = c.map((x, k) => weight[k] * (x - curves[m][k]) / h)
        for (let q = 0; q < bands.length; q++) d.push(q === m && j === 1 ? COST : 0)
        return d
      }))
      const A = J.map((x) => J.map((y) => x.reduce((s, v, k) => s + v * y[k], 0))), g = J.map((x) => -x.reduce((s, v, k) => s + v * r[k], 0))
      let better = false
      for (let tries = 0; tries < 6 && !better; tries++, damp *= 5) {
        const step = solve(A.map((row, i) => row.map((v, j) => (i === j ? v * (1 + damp) + 1e-6 : v))), g, n)
        const next = bands.map((b, m) => limit({ type: b.type, p: b.p.map((v, j) => v + clamp(step[3 * m + j], j === 1 ? -3 : -0.5, j === 1 ? 3 : 0.5)) as Fit['p'] }))
        const c = next.map(curve), rn = errorOf(next, c), en = total(rn)
        if (en < e) { better = true; const gain = (e - en) / e; bands = next; curves = c; r = rn; e = en; damp = Math.max(1e-6, damp / 50); if (gain < 1e-4) round = rounds }
      }
      if (!better) break
    }
    return { bands, curves, e }
  }

  // One filter more at a time, always where most is left to do; then all of them again.
  let best = fit([], 0)
  const count = room ? inside.filter(Boolean).length : weight.length
  while (best.bands.length < o.bands && Math.sqrt(best.e / count) > 0.2) {
    const left = goal.map((g, k) => g - best.curves.reduce((s, c) => s + c[k], 0))
    const flat = smoothK(left, 4), k = flat.reduce((m, v, i) => (inside[i] && Math.abs(v) > Math.abs(flat[m]) ? i : m), grid.findIndex((i) => i >= lo))
    let width = 1
    while (k + width < left.length && k - width >= 0 && (Math.abs(flat[k + width]) > Math.abs(flat[k]) / 2 || Math.abs(flat[k - width]) > Math.abs(flat[k]) / 2)) width++
    const tries: Fit[] = [{ type: 'peaking', p: [Math.log2(f[k]), flat[k], Math.log2(clamp(12 / (2 * width) * 1.4, 0.5, 6))] }]
    const has = (t: FilterType) => best.bands.some((b) => b.type === t)
    if (!has('lowshelf')) tries.push({ type: 'lowshelf', p: [Math.log2(Math.max(150, 2 * FREQS[lo])), clamp(left[grid.findIndex((i) => i >= lo) + 3], -6, 6), -0.5] })
    if (!room && !has('highshelf')) tries.push({ type: 'highshelf', p: [Math.log2(Math.min(5000, FREQS[hi] / 2)), clamp(mean(left.filter((_, i) => inside[i] && f[i] > 6000)), -6, 6), -0.5] })
    const next = tries.map((t) => fit([...best.bands, t], 25)).reduce((x, y) => (y.e < x.e ? y : x))
    if (Math.sqrt(best.e / count) - Math.sqrt(next.e / count) < 0.03) break
    best = next
  }

  const filters = best.bands.filter((b) => Math.abs(b.p[1]) >= 0.4).sort((x, y) => x.p[0] - y.p[0])
    .map((b): AutoEqFilter => [typeToInt(b.type), Math.round(2 ** b.p[0]), Math.round(b.p[1] * 10) / 10, Math.round(2 ** b.p[2] * 100) / 100])
  const eq = eqDb(filters, o.rate)
  // How far off, in the part of the spectrum that is up to this stage. The room is measured against
  // a fixed level, the loudspeaker against the shape of the target.
  const distance = (x: number[]) => {
    const e = FREQS.flatMap((v, i) => { const w = room ? share[i] : 1 - share[i]; return i >= lo && i <= hi && w > 0 ? [[w, x[i] - targetDb(v, target)]] : [] })
    const n = e.reduce((s, [w]) => s + w, 0), m = room ? offset : e.reduce((s, [w, v]) => s + w * v, 0) / n
    return Math.sqrt(e.reduce((s, [w, v]) => s + w * (v - m) ** 2, 0) / n)
  }
  return { filters, pre: filters.length ? -Math.ceil(peakDb(filters) * 10 - 0.02) / 10 : 0, offset, range: [FREQS[lo], FREQS[hi]], eq,
    limited: !room && limited.length > PPO / 6 ? [limited[0], limited[limited.length - 1]] : null,
    before: distance(a.db), after: distance(a.db.map((v, i) => v + eq[i])) }
}

// How much louder (dB) music gets with these filters, on this loudspeaker: pink
// noise, weighted as in ITU-R BS.1770. For comparing corrections fairly.
const K = ([[1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585], [1, -2, 1, -1.99004745483398, 0.99007225036621]] as const)
  .map(([b0, b1, b2, a1, a2]) => ({ b0, b1, b2, a1, a2 }))
export function loudness(eq: number[], speaker: number[]) {
  let all = 0, plain = 0
  FREQS.forEach((f, i) => { const w = 10 ** ((speaker[i] + magnitudeDb(K[0], f, 48000) + magnitudeDb(K[1], f, 48000)) / 10); plain += w; all += w * 10 ** (eq[i] / 10) })
  return db(all / plain)
}

const smoothK = (c: number[], h: number) => c.map((_, i) => mean(c.slice(Math.max(0, i - h / 2), i + h / 2 + 1)))
const TYPES: FilterType[] = ['peaking', 'lowshelf', 'highshelf']
export function eqDb(filters: AutoEqFilter[], rate: number) {
  const c = filters.map(([t, fc, g, q]) => computeCoeffs(TYPES[t], fc, g, q, rate))
  return FREQS.map((x) => c.reduce((s, k) => s + magnitudeDb(k, x, rate), 0))
}

function solve(A: number[][], b: number[], n: number) {
  const x = [...b]
  for (let i = 0; i < n; i++) {
    let p = i
    for (let k = i + 1; k < n; k++) if (Math.abs(A[k][i]) > Math.abs(A[p][i])) p = k
    const row = A[i], v = x[i]
    A[i] = A[p]; A[p] = row; x[i] = x[p]; x[p] = v
    if (Math.abs(A[i][i]) < 1e-12) continue
    for (let k = i + 1; k < n; k++) { const m = A[k][i] / A[i][i]; for (let j = i; j < n; j++) A[k][j] -= m * A[i][j]; x[k] -= m * x[i] }
  }
  for (let i = n - 1; i >= 0; i--) { for (let j = i + 1; j < n; j++) x[i] -= A[i][j] * x[j]; x[i] = Math.abs(A[i][i]) < 1e-12 ? 0 : x[i] / A[i][i] }
  return x
}

export const toModel = (name: string, positions: number, d: Design): AutoEqModel =>
  ({ n: name, src: 'measured', rig: `${positions} position${positions === 1 ? '' : 's'}`, cat: 'loudspeaker', pre: Math.max(-24, d.pre), f: d.filters })
