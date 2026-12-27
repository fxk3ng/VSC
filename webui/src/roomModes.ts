// The resonances of a room whose walls stand upright on any outline: the cosines of the rectangle around
// it, added up so that they fit the outline best (Rayleigh-Ritz). A hard wall needs no condition of its own
// then. All integrals over the outline are exact. For a rectangle this gives the well-known formula.
import type { Corner } from './roomShape'

export type Plan = {
  n: number; kx: Float64Array; ky: Float64Array              // k² of each resonance, its part along x and along y (1/m²)
  edge: Float64Array                                         // how strongly it touches the walls: integral of p² along them, by area (1/m)
  at: (x: number, y: number) => Float64Array                 // all of them at one place, in m. The mean of p² over the room is 1
}
const sinc = (x: number) => (Math.abs(x) < 1e-6 ? 1 - x * x / 6 : Math.sin(x) / x)

// Integral of cos(a x) cos(b y) over the outline, by Green's theorem along its walls.
function overArea(c: Corner[], a: number, b: number): number {
  let s = 0
  c.forEach(([x, y], i) => {
    const [u, v] = c[(i + 1) % c.length], dx = u - x, dy = v - y
    if (a) for (const g of [1, -1]) { const p = a * x + g * b * y, q = a * dx + g * b * dy; s += dy / a / 2 * Math.sin(p + q / 2) * sinc(q / 2) }
    else if (b) for (const g of [1, -1]) { const p = b * y + g * a * x, q = b * dy + g * a * dx; s -= dx / b / 2 * Math.sin(p + q / 2) * sinc(q / 2) }
    else s += (x * v - u * y) / 2
  })
  return s
}

// Householder and QL for a symmetric matrix, rows in v; after Bowdler, Martin, Reinsch and Wilkinson (EISPACK tred2, tql2).
function eigen(v: Float64Array[], n: number): Float64Array {
  const d = Float64Array.from(v[n - 1]), e = new Float64Array(n)
  for (let i = n - 1; i > 0; i--) {
    let scale = 0, h = 0
    for (let k = 0; k < i; k++) scale += Math.abs(d[k])
    if (scale === 0) { e[i] = d[i - 1]; for (let j = 0; j < i; j++) { d[j] = v[i - 1][j]; v[i][j] = 0; v[j][i] = 0 } }
    else {
      for (let k = 0; k < i; k++) { d[k] /= scale; h += d[k] * d[k] }
      let f = d[i - 1], g = f > 0 ? -Math.sqrt(h) : Math.sqrt(h)
      e[i] = scale * g; h -= f * g; d[i - 1] = f - g
      for (let j = 0; j < i; j++) e[j] = 0
      for (let j = 0; j < i; j++) { f = d[j]; v[j][i] = f; g = e[j] + v[j][j] * f; for (let k = j + 1; k < i; k++) { g += v[k][j] * d[k]; e[k] += v[k][j] * f } e[j] = g }
      f = 0
      for (let j = 0; j < i; j++) { e[j] /= h; f += e[j] * d[j] }
      const hh = f / (h + h)
      for (let j = 0; j < i; j++) e[j] -= hh * d[j]
      for (let j = 0; j < i; j++) { f = d[j]; g = e[j]; for (let k = j; k < i; k++) v[k][j] -= f * e[k] + g * d[k]; d[j] = v[i - 1][j]; v[i][j] = 0 }
    }
    d[i] = h
  }
  for (let i = 0; i < n - 1; i++) {
    v[n - 1][i] = v[i][i]; v[i][i] = 1
    const h = d[i + 1]
    if (h !== 0) {
      for (let k = 0; k <= i; k++) d[k] = v[k][i + 1] / h
      for (let j = 0; j <= i; j++) { let g = 0; for (let k = 0; k <= i; k++) g += v[k][i + 1] * v[k][j]; for (let k = 0; k <= i; k++) v[k][j] -= g * d[k] }
    }
    for (let k = 0; k <= i; k++) v[k][i + 1] = 0
  }
  for (let j = 0; j < n; j++) { d[j] = v[n - 1][j]; v[n - 1][j] = 0 }
  v[n - 1][n - 1] = 1; e[0] = 0
  for (let i = 1; i < n; i++) e[i - 1] = e[i]
  e[n - 1] = 0
  let f = 0, tst = 0
  for (let l = 0; l < n; l++) {
    tst = Math.max(tst, Math.abs(d[l]) + Math.abs(e[l]))
    let m = l
    while (m < n - 1 && Math.abs(e[m]) > 2 ** -52 * tst) m++
    if (m > l) for (let turn = 0; turn < 60; turn++) {
      let g = d[l], p = (d[l + 1] - g) / (2 * e[l]), r = p < 0 ? -Math.hypot(p, 1) : Math.hypot(p, 1)
      d[l] = e[l] / (p + r); d[l + 1] = e[l] * (p + r)
      const dl1 = d[l + 1], h = g - d[l]
      for (let i = l + 2; i < n; i++) d[i] -= h
      f += h; p = d[m]
      let c = 1, c2 = 1, c3 = 1, s = 0, s2 = 0
      const el1 = e[l + 1]
      for (let i = m - 1; i >= l; i--) {
        c3 = c2; c2 = c; s2 = s; g = c * e[i]; const q = c * p
        r = Math.hypot(p, e[i]); e[i + 1] = s * r; s = e[i] / r; c = p / r; p = c * d[i] - s * g; d[i + 1] = q + s * (c * g + s * d[i])
        for (let k = 0; k < n; k++) { const row = v[k], t = row[i + 1]; row[i + 1] = s * row[i] + c * t; row[i] = c * row[i] - s * t }
      }
      p = -s * s2 * c3 * el1 * e[l] / dl1; e[l] = s * p; d[l] = c * p
      if (Math.abs(e[l]) <= 2 ** -52 * tst) break
    }
    d[l] += f; e[l] = 0
  }
  return d
}

// c: corners in m, w by l the rectangle around them. Resonances up to k² = top, from at most `most` cosines.
export function planModes(c: Corner[], w: number, l: number, top: number, most = 300): Plan {
  let base: [number, number][] = []
  const k2 = ([p, q]: [number, number]) => (Math.PI * p / w) ** 2 + (Math.PI * q / l) ** 2
  for (let p = 0; k2([p, 0]) < top; p++) for (let q = 0; k2([p, q]) < top; q++) base.push([p, q])
  base = base.sort((a, b) => k2(a) - k2(b)).slice(0, most)
  const P = Math.max(...base.map((b) => b[0])), Q = Math.max(...base.map((b) => b[1])), n = base.length, full = overArea(c, 0, 0)
  const table = Array.from({ length: 2 * P + 1 }, (_, p) => Float64Array.from({ length: 2 * Q + 1 }, (_, q) => overArea(c, Math.PI * p / w, Math.PI * q / l) / full))
  const size = base.map(([p, q]) => Math.sqrt((p ? 2 : 1) * (q ? 2 : 1)))
  const make = (f: (p: number, q: number, u: number, v: number) => number) => base.map(([p, q], i) => Float64Array.from({ length: n }, (_, j) => f(p, q, ...base[j]) * size[i] * size[j] / 4))
  const parts = (p: number, q: number, u: number, v: number, sx: number, sy: number) => table[Math.abs(p - u)][Math.abs(q - v)] + sx * table[p + u][Math.abs(q - v)] + sy * table[Math.abs(p - u)][q + v] + sx * sy * table[p + u][q + v]
  const mass = make((p, q, u, v) => parts(p, q, u, v, 1, 1)), X = make((p, q, u, v) => p * u * (Math.PI / w) ** 2 * parts(p, q, u, v, -1, 1)), Y = make((p, q, u, v) => q * v * (Math.PI / l) ** 2 * parts(p, q, u, v, 1, -1))

  // On the outline the cosines depend on each other, almost: Cholesky with pivots keeps those that add something.
  const G = mass.map((r) => Float64Array.from(r)), order = base.map((_, i) => i), R: Float64Array[] = []
  let m = 0
  for (; m < n; m++) {
    let best = m
    for (let i = m + 1; i < n; i++) if (G[order[i]][order[i]] > G[order[best]][order[best]]) best = i
    const swap = order[m]; order[m] = order[best]; order[best] = swap
    const o = order[m], pivot = G[o][o]
    if (pivot < 1e-7) break
    const row = new Float64Array(n), s = Math.sqrt(pivot)
    for (let i = m; i < n; i++) row[order[i]] = G[o][order[i]] / s
    for (let i = m + 1; i < n; i++) { const a = order[i], g = G[a], ra = row[a]; if (ra) for (let j = m + 1; j < n; j++) g[order[j]] -= ra * row[order[j]] }
    R.push(row)
  }
  // Each kept cosine in terms of functions that do not depend on each other: solve R' z = x.
  const solve = (A: Float64Array[]) => {
    const half = Array.from({ length: m }, () => new Float64Array(m))
    for (let j = 0; j < m; j++) for (let i = 0; i < m; i++) { let s = A[order[i]][order[j]]; for (let k = 0; k < i; k++) s -= R[k][order[i]] * half[k][j]; half[i][j] = s / R[i][order[i]] }
    const out = Array.from({ length: m }, () => new Float64Array(m))
    for (let i = 0; i < m; i++) for (let j = 0; j < m; j++) { let s = half[i][j]; for (let k = 0; k < j; k++) s -= R[k][order[j]] * out[i][k]; out[i][j] = s / R[j][order[j]] }
    return out
  }
  const A = solve(X), B = solve(Y), V = A.map((r, i) => r.map((v, j) => (v + B[i][j] + A[j][i] + B[j][i]) / 2)), d = eigen(V, m)
  const keep = Array.from(d, (v, i) => [v, i] as const).filter(([v]) => v < top).sort((a, b) => a[0] - b[0]).map(([, i]) => i)
  const kx = new Float64Array(keep.length), ky = new Float64Array(keep.length), C: Float64Array[] = []
  keep.forEach((q, t) => {
    let x = 0
    for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j < m; j++) s += A[i][j] * V[j][q]; x += s * V[i][q] }
    kx[t] = Math.max(0, x); ky[t] = Math.max(0, d[q] - x)
    const z = new Float64Array(n)                                                                    // back to the cosines: R z = v
    for (let i = m - 1; i >= 0; i--) { let s = V[i][q]; for (let j = i + 1; j < m; j++) s -= R[i][order[j]] * z[order[j]]; z[order[i]] = s / R[i][order[i]] }
    C.push(z.map((v, i) => v * size[i]))
  })
  const seen = new Map<string, Float64Array>()
  const at = (x: number, y: number) => {
    const key = `${x.toFixed(4)} ${y.toFixed(4)}`, old = seen.get(key)
    if (old) return old
    const cx = Array.from({ length: P + 1 }, (_, p) => Math.cos(Math.PI * p * x / w)), cy = Array.from({ length: Q + 1 }, (_, q) => Math.cos(Math.PI * q * y / l)), f = base.map(([p, q]) => cx[p] * cy[q])
    const out = Float64Array.from(C, (z) => { let s = 0; for (let i = 0; i < n; i++) s += z[i] * f[i]; return s })
    if (seen.size > 20000) seen.clear()
    seen.set(key, out)
    return out
  }
  const edge = new Float64Array(keep.length)
  c.forEach(([x, y], i) => {
    const [u, v] = c[(i + 1) % c.length], long = Math.hypot(u - x, v - y), steps = Math.max(4, Math.ceil(long / 0.1))
    for (let s = 0; s < steps; s++) { const t = (s + 0.5) / steps, p = at(x + t * (u - x), y + t * (v - y)); for (let q = 0; q < p.length; q++) edge[q] += p[q] ** 2 * long / steps / full }
  })
  seen.clear()
  return { n: keep.length, kx, ky, edge, at }
}
