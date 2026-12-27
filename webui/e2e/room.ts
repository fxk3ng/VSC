import { fft, sweepAt, type Sweep } from '../src/measure'
import type { Place, Room } from '../src/placement'

// A room to test against, calculated in another way than placement.ts does it: with mirror
// images of the loudspeaker, in time. The walls can differ, which placement.ts knows nothing about.
export type Walls = [number, number, number, number, number, number]       // reflected: front, back, left, right, floor, ceiling
export const WALLS: Walls = [0.92, 0.88, 0.9, 0.9, 0.85, 0.9]
export type More = { walls?: Walls; desk?: number; until?: number }       // desk: how much a desk reflects
const C = 343.4

export function roomIr(r: Room, p: Place, side: number, fs: number, o: More = {}): Float64Array {
  const L = r.length / 100, W = r.width / 100, H = r.height / 100, g = o.walls ?? WALLS, until = o.until ?? 0.5
  const s = [p.wall / 100, (p.left + side * p.base) / 100, p.high / 100], e = [(p.wall + p.seat) / 100, (p.left + p.base / 2) / 100, p.ear / 100]
  const out = new Float64Array(Math.ceil((until + 0.05) * fs)), far = C * until
  const add = (d: number, a: number) => {
    const t = d / C * fs, k = Math.floor(t), n = 8
    for (let i = Math.max(0, k - n + 1); i <= k + n && i < out.length; i++) { const x = i - t; out[i] += a / d * (Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * Math.cos(Math.PI / 2 * x / (n + 1)) ** 2 }
  }
  const axis = (size: number, from: number, to: number, a: number, b: number) => {
    const list: [number, number][] = []
    for (let m = -Math.ceil(far / size); m <= Math.ceil(far / size); m++) for (const u of [0, 1]) {
      const x = 2 * m * size + (u ? -from : from) - to
      if (Math.abs(x) < far) list.push([x * x, a ** Math.abs(m - u) * b ** Math.abs(m)])
    }
    return list
  }
  const [ax, ay, az] = [axis(L, s[0], e[0], g[0], g[1]), axis(W, s[1], e[1], g[2], g[3]), axis(H, s[2], e[2], g[4], g[5])]
  for (const [x, a] of ax) for (const [y, b] of ay) if (x + y < far * far) for (const [z, c] of az) { const d = x + y + z; if (d < far * far) add(Math.sqrt(d), a * b * c) }
  if (o.desk) add(Math.hypot(s[0] - e[0], s[1] - e[1], s[2] + e[2] - 1.48), o.desk)
  return out
}

// What a microphone at the seat records: both loudspeakers one after the other, or one.
export function recordRoom(s: Sweep, r: Room, p: Place, o: More & { noise?: number; low?: number; sides?: number[]; latency?: number; gain?: number } = {}): Float32Array {
  const fs = s.inRate, total = Math.round((s.seconds + (s.thenAt ?? 0) + 2.2) * fs), n = 2 ** Math.ceil(Math.log2(total)), out = new Float32Array(total), level = 10 ** (s.levelDb / 20) * (o.gain ?? 0.3)
  ;(o.sides ?? (s.thenAt ? [0, 1] : [0])).forEach((side, turn) => {
    const xr = new Float64Array(n), xi = new Float64Array(n), hr = new Float64Array(n), hi = new Float64Array(n)
    for (let i = 0; i < s.seconds * fs * s.ratio; i++) xr[i] = level * sweepAt(i / (fs * s.ratio), s)
    hr.set(roomIr(r, p, side, fs, o)); fft(xr, xi); fft(hr, hi)
    for (let k = 0; k < n; k++) {
      const f = Math.min(k, n - k) * fs / n, q = (o.low ?? 45) / Math.max(f, 1), v = 1 / Math.sqrt(1 + q ** 8) / n, a = xr[k] * hr[k] - xi[k] * hi[k], b = xr[k] * hi[k] + xi[k] * hr[k]
      xr[k] = a * v; xi[k] = b * v
    }
    fft(xr, xi, true)
    const at = Math.round((0.6 + (o.latency ?? 0.02) + turn * (s.thenAt ?? 0)) * fs * s.ratio)
    for (let i = at; i < total; i++) out[i] += xr[i - at]
  })
  let seed = 1
  for (let i = 0; i < total; i++) { seed = (seed * 16807) % 2147483647; out[i] += (o.noise ?? 0) * (seed / 1073741823.5 - 1) }
  return out
}
