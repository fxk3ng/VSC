import { cornersOf, inside } from '../src/roomShape'
import type { Place, Room } from '../src/placement'

// A room on any outline to test against, calculated in another way than placement.ts does it: the wave
// itself, step by step on a grid (finite differences in time). It knows nothing about resonances.
// Returns the pressure at the ears for one loudspeaker, good up to about 300 Hz. soft: what the walls absorb.
export function waves(r: Room, p: Place, side: number, o: { soft?: (surface: number) => number; seconds?: number; grid?: number } = {}): { rate: number; ir: Float64Array } {
  const h = o.grid ?? 0.1, C = 343.4, lam = 1 / Math.sqrt(3), dt = h * lam / C, c = cornersOf(r), nx = Math.round(r.width / 100 / h), ny = Math.round(r.length / 100 / h), nz = Math.round(r.height / 100 / h)
  const X = nx + 2, Y = ny + 2, Z = nz + 2, at = (x: number, y: number, z: number) => (z * Y + y) * X + x, size = X * Y * Z
  const air = new Uint8Array(size)
  for (let z = 1; z <= nz; z++) for (let y = 1; y <= ny; y++) for (let x = 1; x <= nx; x++) if (inside(c, (x - 0.5) * h * 100, (y - 0.5) * h * 100)) air[at(x, y, z)] = 1
  // Air next to a wall has fewer neighbours, and the wall takes a little away.
  const steps = [1, -1, X, -X, X * Y, -X * Y], cells: number[] = [], K: number[] = [], loss: number[] = [], soft = o.soft ?? (() => 0.04)
  for (let i = 0; i < size; i++) if (air[i]) { let k = 0, b = 0; steps.forEach((d, s) => { if (air[i + d]) k++; else b += soft(s) }); cells.push(i); K.push(k); loss.push(lam * b / 2) }
  const spread = (x: number, y: number, z: number) => {          // between the grid points
    const g = [x / h + 0.5, y / h + 0.5, z / h + 0.5], b = g.map(Math.floor), out: [number, number][] = []
    for (let m = 0; m < 8; m++) { const q = [m & 1, (m >> 1) & 1, m >> 2], w = q.reduce((v, on, i) => v * (on ? g[i] - b[i] : 1 - g[i] + b[i]), 1), i = at(b[0] + q[0], b[1] + q[1], b[2] + q[2]); if (air[i]) out.push([i, w]) }
    const all = out.reduce((v, [, w]) => v + w, 0); return out.map(([i, w]): [number, number] => [i, w / all])
  }
  const from = spread((p.left + side * p.base) / 100, p.wall / 100, p.high / 100), to = spread((p.left + p.base / 2) / 100, (p.wall + p.seat) / 100, p.ear / 100)
  const n = Math.round((o.seconds ?? 0.6) / dt), ir = new Float64Array(n), cell = Int32Array.from(cells), k = Float32Array.from(K), a = Float32Array.from(loss)
  let now = new Float32Array(size), old = new Float32Array(size)
  const l2 = lam * lam, XY = X * Y
  for (let t = 0; t < n; t++) {
    for (let q = 0; q < cell.length; q++) { const i = cell[q]; old[i] = ((2 - k[q] * l2) * now[i] + l2 * (now[i + 1] + now[i - 1] + now[i + X] + now[i - X] + now[i + XY] + now[i - XY]) - (1 - a[q]) * old[i]) / (1 + a[q]) }
    // A short push, without the part below 10 Hz that a closed room would keep for ever.
    const s = t * dt * 900, push = s < 6 ? (1 - 2 * (Math.PI * (s - 3) / 3) ** 2) * Math.exp(-((Math.PI * (s - 3) / 3) ** 2)) : 0
    if (push) for (const [i, w] of from) old[i] += w * push
    const swap = now; now = old; old = swap
    for (const [i, w] of to) ir[t] += w * now[i]
  }
  return { rate: 1 / dt, ir }
}
// The level at some tones, against what the push itself contains.
export function levels(x: { rate: number; ir: Float64Array }, tones: number[]): { re: number; im: number }[] {
  const dt = 1 / x.rate
  return tones.map((f) => {
    let re = 0, im = 0, a = 0, b = 0
    const w = 2 * Math.PI * f * dt
    x.ir.forEach((v, t) => { re += v * Math.cos(w * t); im -= v * Math.sin(w * t) })
    for (let t = 0; t * dt * 900 < 6; t++) { const s = t * dt * 900, u = (Math.PI * (s - 3) / 3) ** 2, p = (1 - 2 * u) * Math.exp(-u); a += p * Math.cos(w * t); b -= p * Math.sin(w * t) }
    const d = a * a + b * b; return { re: (re * a + im * b) / d, im: (im * a - re * b) / d }
  })
}
