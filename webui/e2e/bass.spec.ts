import { test, expect } from '@playwright/test'
import { roomIr } from './room'
import type { Room } from '../src/placement'
import { deconvolve, fft, FREQS, mid, type Shot, type Sweep, sweepAt } from '../src/measure'
import type { Shots, Who } from '../src/library'
import { computeCoeffs, type FilterType } from '../src/dsp'
import { absorb, arriving, even, judge, PLAIN, plan, type Set, SOUND, together } from '../src/bass'

// Several loudspeakers and subwoofers: calculated here from rooms and loudspeakers that are known.
const FS = 48000, PRE = 0.05, WIN = { gateMs: 8, cycles: 3 }
type P = [number, number, number]                                    // cm from the front wall, the left wall and the floor
type Kind = { ms: number; gain?: number; filters?: [FilterType, number, number, number][] }
const at = (c: number[], f: number) => c[FREQS.findIndex((x) => x >= f)]

// A loudspeaker without a room: a pulse between two samples, through filters.
function pulse({ ms, gain = 1, filters = [] }: Kind, n = 0.8 * FS): Float64Array {
  let x = new Float64Array(n); const t = ms / 1000 * FS
  for (let i = Math.max(0, Math.floor(t) - 24); i < t + 24; i++) { const d = i - t; x[i] = gain * (Math.abs(d) < 1e-9 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d)) * Math.cos(Math.PI / 2 * d / 25) ** 2 }
  for (const [type, f, g, q] of filters) {
    const c = computeCoeffs(type, f, g, q, FS), y = new Float64Array(n); let a = 0, b = 0
    for (let i = 0; i < n; i++) { y[i] = c.b0 * x[i] + a; a = c.b1 * x[i] - c.a1 * y[i] + b; b = c.b2 * x[i] - c.a2 * y[i] }
    x = y
  }
  return x
}
const BOX: Kind['filters'] = [['highpass', 45, 0, 0.7]], SMALL: Kind['filters'] = [['highpass', 100, 0, 0.7], ['highpass', 100, 0, 0.7]], SUB: Kind['filters'] = [['highpass', 25, 0, 0.7], ['lowpass', 250, 0, 0.7]]
const cut = (x: Float64Array, rate: number): Shot => {               // as deconvolve() leaves it
  let top = 0, d = 0
  for (const v of x) top = Math.max(top, Math.abs(v))
  while (Math.abs(x[d]) < 0.4 * top) d++
  const ir = Float32Array.from({ length: Math.round(0.65 * rate) }, (_, i) => x[i + d - Math.round(PRE * rate)] ?? 0)
  return { rate, ir, direct: Math.round(PRE * rate), noise: new Float32Array(0.4 * rate).fill(1e-7), peak: 0.1, snrDb: 60, distortion: 0, at: d / rate + 0.63, lag: d / rate + 0.63 }
}
const subs = (n: number, from = 3): Who[] => Array.from({ length: n }, (_, i) => ({ role: 'Sub', channel: i + from }))

test('one recording of five loudspeakers that overlap: each comes out as if it had been alone', () => {
  const kinds: Kind[] = [{ ms: 6, filters: BOX }, { ms: 6.5, gain: 0.7, filters: BOX }, { ms: 5.2, filters: SMALL }, { ms: 13, gain: 1.5, filters: SUB }, { ms: 9.31, gain: -0.5, filters: BOX }]
  const s: Sweep = { inRate: FS, ratio: 1.00005, f1: 15, f2: 22000, seconds: 4, levelDb: -20, starts: [0, 1.5, 3, 4.5, 6] }, n = 2 ** 20, out = new Float64Array(n)
  kinds.forEach((k, i) => {
    const xr = new Float64Array(n), xi = new Float64Array(n), hr = new Float64Array(n), hi = new Float64Array(n), from = (0.6 + 0.02 + s.starts![i]) * FS * s.ratio
    for (let j = Math.floor(from); j < from + s.seconds * FS * s.ratio + 1; j++) { const v = 0.1 * sweepAt((j - from) / (FS * s.ratio), s); xr[j] = v + 0.6 * v * v }      // 3 % second harmonic
    hr.set(pulse(k)); fft(xr, xi); fft(hr, hi)
    for (let q = 0; q < n; q++) { const a = xr[q] * hr[q] - xi[q] * hi[q]; xi[q] = (xr[q] * hi[q] + xi[q] * hr[q]) / n; xr[q] = a / n }
    fft(xr, xi, true); for (let j = 0; j < n; j++) out[j] += xr[j]
  })
  let seed = 1
  const y = Float32Array.from(out.subarray(0, 12.2 * FS), (v) => { seed = (seed * 16807) % 2147483647; return v + 2e-5 * (seed / 1073741823.5 - 1) }), shots = deconvolve(y, s, kinds.map((_, i) => i === 3))
  expect(shots).toHaveLength(5)
  for (const [i, ms] of [[1, 0.5], [4, 3.31]]) expect(Math.abs((shots[i].at - shots[0].at) * 1000 - ms), `loudspeaker ${i}`).toBeLessThan(0.02)
  const set: Set = { who: [...['L', 'R', 'C', 'Sub', 'Ls'].map((role, i) => ({ role, channel: i + 1 }))] as Who[], places: ['0,0'], shots: Object.fromEntries(shots.map((x, i) => [`0,0:${i}`, x])) }
  const alone: Set = { ...set, shots: Object.fromEntries(kinds.map((k, i) => [`0,0:${i}`, cut(pulse(k), FS)])) }, flat = { level: 0, distance: 200, phase: false, cut: 0 }
  kinds.forEach((_, i) => {
    const a = arriving(set, i, flat, null, WIN)!.steady.db, b = arriving(alone, i, flat, null, WIN)!.steady.db, [from, to] = i === 3 ? [30, 200] : i === 2 ? [80, 18000] : [40, 18000]
    expect(Math.max(...FREQS.map((f, k) => (f < from || f > to ? 0 : Math.abs(a[k] - b[k])))), `loudspeaker ${i}`).toBeLessThan(0.5)
    expect(shots[i].snrDb).toBeGreaterThan(40); expect(shots[i].distortion).toBeLessThan(0.06)
  })
  // Two at once: in the bass the phase between them is right, too.
  const both = (m: Set) => { const x = together({ ...m, who: m.who.map((w, i) => ({ ...w, role: i === 0 || i === 3 ? 'Sub' : 'C' })) as Who[] }, [PLAIN, { ...PLAIN, delay: 3 }])[0]; return [40, 60, 80, 120].map((f) => 10 * Math.log10(x.re[f] ** 2 + x.im[f] ** 2)) }
  both(set).forEach((v, i) => expect(Math.abs(v - both(alone)[i])).toBeLessThan(0.4))
})

// The microphone is placed at x and y from the middle of the seats, in a room of 6 x 4 x 2.5 m.
const ROOM = { length: 600, width: 400, height: 250 } as Room
const inRoom = (src: P[], mics: P[]): Set => {
  const shots: Shots = {}, places = mics.map((_, i) => `${i * 30},0`), rate = 3000
  mics.forEach((m, q) => src.forEach((s, i) => { shots[`${places[q]}:${i}`] = cut(roomIr(ROOM, { wall: s[0], left: s[1], high: s[2], base: 2 * (m[1] - s[1]), seat: m[0] - s[0], ear: m[2] } as any, 0, rate, { until: 0.45 }), rate) }))
  return { who: subs(src.length), shots, places }
}
test('subwoofers: the same signal, adjusted for all seats, or taking in the wave at the back wall', async () => {
  const seats: P[] = [[350, 200, 120], [350, 130, 120], [430, 270, 120]], back = [false, false, true, true], m = inRoom([[10, 100, 125], [10, 300, 125], [590, 100, 125], [590, 300, 125]], seats)
  const same = judge(m, back.map(() => PLAIN), 80), trims = await even(m, 80), alike = judge(m, trims, 80), taken = absorb(m, back, 80), quiet = judge(m, taken, 80)
  expect(alike.apart).toBeLessThan(0.55 * same.apart); expect(alike.level).toBeGreaterThan(same.level - 3)
  expect(await even(m, 80)).toEqual(trims)                           // the same every time
  expect(Math.min(...trims.map((t) => t.delay))).toBe(0); expect(Math.max(...trims.map((t) => t.level))).toBe(0)
  // 5.8 m from one array to the other: 16.9 ms, and a little less than what arrives.
  expect(taken.slice(0, 2)).toEqual([PLAIN, PLAIN]); expect(taken[2]).toEqual(taken[3]); expect(taken[2].phase).toBe(true)
  expect(Math.abs(taken[2].delay - 580 / SOUND * 1000)).toBeLessThan(1); expect(taken[2].level).toBeLessThan(0); expect(taken[2].level).toBeGreaterThan(-4)
  // Also with a single seat, and one exactly between the walls, where waiting one round trip longer looks nearly as good.
  for (const seat of [[350, 200, 120], [300, 150, 120]] as P[]) expect(Math.abs(absorb(inRoom([[10, 100, 125], [10, 300, 125], [590, 100, 125], [590, 300, 125]], [seat]), back, 80)[2].delay - 580 / SOUND * 1000), `seat ${seat}`).toBeLessThan(1.2)
  expect(quiet.apart).toBeLessThan(0.6); expect(quiet.decay).toBeLessThan(0.5 * same.decay)
})

test('levels, distances, crossovers and the subwoofer: what is measured is made up for', () => {
  // The subwoofer takes 9 ms for itself, is connected the wrong way round and 6 dB louder.
  const kinds: Kind[] = [{ ms: 5.824, filters: BOX }, { ms: 6.989, gain: 0.7, filters: BOX }, { ms: 5.242, gain: 1.2, filters: SMALL }, { ms: 14, gain: -2, filters: SUB }, { ms: 14, gain: -2, filters: SUB }]
  const who: Who[] = [{ role: 'L', channel: 1 }, { role: 'R', channel: 2 }, { role: 'C', channel: 3 }, ...subs(2, 7)], m: Set = { who, places: ['0,0'], shots: Object.fromEntries(kinds.map((k, i) => [`0,0:${i}`, cut(pulse(k), FS)])) }
  const p = plan(m, [PLAIN, PLAIN], [false, false], 200, WIN), box = (r: string) => p.boxes.find((b) => b.role === r)!
  expect(p.crossover).toBe(80); expect(p.boxes.map((b) => b.role)).toEqual(['L', 'R', 'C', 'Sub'])
  expect(box('L')).toMatchObject({ distance: 200, cut: 80, phase: false }); expect(Math.abs(box('R').distance - 240)).toBeLessThanOrEqual(1); expect(Math.abs(box('C').distance - 180)).toBeLessThanOrEqual(1)
  expect(box('L').level).toBeCloseTo(-3.1, 1); expect(box('R').level).toBeCloseTo(0, 5); expect(box('C').level).toBeCloseTo(-4.7, 1)
  expect(box('L').from).toBeLessThan(50); expect(box('C').from).toBeGreaterThan(80); expect(box('C').cut).toBeGreaterThan(box('C').from); expect(box('C').cut).toBeLessThanOrEqual(150)
  expect(box('Sub').phase).toBe(true); expect(box('Sub').distance).toBeGreaterThan(400); expect(p.fits).toBeGreaterThan(-0.6)
  expect(p.short).toBe(0); expect(p.turned).toEqual([])
  const right = { ...m, shots: { ...m.shots, '0,0:1': cut(pulse({ ...kinds[1], gain: -0.7 }), FS) } }
  expect(plan(right, [PLAIN, PLAIN], [false, false], 200, WIN)).toMatchObject({ turned: ['R'], boxes: p.boxes.map(({ role, distance }) => ({ role, distance: role === 'Sub' ? expect.any(Number) : distance })) })

  // Together they are level, down to where the subwoofer ends. Two of them share the signal.
  const now = (r: string) => { const b = box(r); return { level: b.level, distance: b.distance, phase: b.phase, cut: b.cut } }
  const whole = [0, 1, 2].map((i) => arriving(m, i, now(who[i].role), { ...now('Sub'), trims: p.subs }, WIN)!.steady.db)
  for (const c of whole) for (const f of [35, 50, 63, 80, 100, 125, 160, 250, 1000]) expect(Math.abs(at(c, f) - mid(c)), `${f} Hz`).toBeLessThan(2.4)
  // With the wrong polarity there is a hole.
  const wrong = arriving(m, 0, now('L'), { ...now('Sub'), phase: false, trims: p.subs }, WIN)!.steady.db
  expect(at(wrong, 80) - mid(wrong)).toBeLessThan(-8)
})

test('a subwoofer that is too quiet, and none at all', () => {
  const who: Who[] = [{ role: 'L', channel: 1 }, { role: 'R', channel: 2 }, ...subs(1)], of = (gain: number, w = who): Set => ({ who: w, places: ['0,0'], shots: Object.fromEntries(([{ ms: 6, filters: BOX }, { ms: 6, filters: BOX }, { ms: 7, gain, filters: SUB }] as Kind[]).map((k, i) => [`0,0:${i}`, cut(pulse(k), FS)])) })
  const p = plan(of(0.5), [PLAIN], [false], 200, WIN), level = (r: string) => p.boxes.find((b) => b.role === r)!.level
  expect(level('Sub')).toBeCloseTo(0, 5); expect(level('L')).toBeLessThan(-5); expect(level('L')).toBeGreaterThan(-8); expect(p.short).toBe(0)
  expect(plan(of(0.05), [PLAIN], [false], 200, WIN).short).toBeGreaterThan(5)
  const none = plan(of(1, who.slice(0, 2)), [], [], 150, WIN)
  expect(none.boxes.map((b) => [b.role, Math.abs(b.level), b.distance, b.cut])).toEqual([['L', 0, 150, 0], ['R', 0, 150, 0]]); expect(none.subs).toEqual([])
})
