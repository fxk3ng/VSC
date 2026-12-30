// The QR code of a pairing link: bytes, level M, up to 106 of them (versions 1 to 6). Made here,
// because the link must not go to anybody. Each row is a string of 0 and 1, without the quiet edge.

// Per version: check bytes per block, blocks, and all bytes.
const VERSIONS = [[10, 1, 26], [16, 1, 44], [26, 1, 70], [18, 2, 100], [24, 2, 134], [16, 4, 172]]

// Reed-Solomon over GF(256) with x^8 + x^4 + x^3 + x^2 + 1.
const times = (a: number, b: number) => { let r = 0; for (let i = 7; i >= 0; i--) r = (r << 1) ^ ((r >> 7) * 0x11d) ^ (((b >> i) & 1) * a); return r }
function check(data: number[], n: number) {
  let gen = [1]
  for (let i = 0, root = 1; i < n; i++, root = times(root, 2)) gen = [...gen, 0].map((c, j) => c ^ (j ? times(gen[j - 1], root) : 0))
  const rest = [...data, ...Array(n).fill(0)]
  for (let i = 0; i < data.length; i++) { const lead = rest[i]; if (lead) gen.forEach((g, j) => { rest[i + j] ^= times(g, lead) }) }
  return rest.slice(data.length)
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0, (_, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => ((x / 3 | 0) + (y / 2 | 0)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
]

export function qrCode(text: string): string[] | null {
  const bytes = [...new TextEncoder().encode(text)]
  const version = VERSIONS.findIndex(([ec, blocks, all]) => all - ec * blocks >= bytes.length + 2) + 1
  if (!version) return null
  const [ec, blocks, all] = VERSIONS[version - 1], room = all - ec * blocks, size = 17 + 4 * version

  // 0100, the length, the bytes, 0000: all of it is moved by half a byte.
  const long = [4, bytes.length >> 4, bytes.length & 15, ...bytes.flatMap((b) => [b >> 4, b & 15]), 0]
  const data = Array.from({ length: room }, (_, i) => (2 * i < long.length ? long[2 * i] * 16 + long[2 * i + 1] : (i - long.length / 2) % 2 ? 0x11 : 0xec))
  const per = room / blocks, parts = Array.from({ length: blocks }, (_, b) => data.slice(b * per, (b + 1) * per)), checks = parts.map((p) => check(p, ec))
  const woven = [parts, checks].flatMap((g) => g[0].flatMap((_, i) => g.map((p) => p[i])))

  // The fixed parts. What is still undefined afterwards is for the data.
  const fixed: (boolean | undefined)[][] = Array.from({ length: size }, () => Array(size).fill(undefined))
  const put = (x: number, y: number, on: boolean) => { if (x >= 0 && y >= 0 && x < size && y < size) fixed[y][x] = on }
  for (let i = 0; i < size; i++) { put(6, i, i % 2 === 0); put(i, 6, i % 2 === 0) }
  const ring = (cx: number, cy: number, far: number, on: (d: number) => boolean) => { for (let y = -far; y <= far; y++) for (let x = -far; x <= far; x++) put(cx + x, cy + y, on(Math.max(Math.abs(x), Math.abs(y)))) }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) ring(x, y, 4, (d) => d !== 2 && d !== 4)
  if (version > 1) ring(size - 7, size - 7, 2, (d) => d !== 1)
  const format = (m: (boolean | undefined)[][], mask: number) => {
    let r = mask; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >> 9) * 0x537)
    const bits = ((mask << 10) | r) ^ 0x5412, bit = (i: number) => ((bits >> i) & 1) === 1              // level M is 00
    for (let i = 0; i < 15; i++) {
      m[i < 6 ? i : i < 8 ? i + 1 : size - 15 + i][8] = bit(i)
      m[8][i < 8 ? size - 1 - i : i === 8 ? 7 : 14 - i] = bit(i)
    }
    m[size - 8][8] = true
  }
  format(fixed, 0)

  const drawn = MASKS.map((mask, n) => {
    const m = fixed.map((r) => [...r]); let i = 0
    for (let right = size - 1; right > 0; right -= 2) {
      if (right === 6) right = 5
      for (let v = 0; v < size; v++) for (const x of [right, right - 1]) {
        const y = ((right + 1) & 2) === 0 ? size - 1 - v : v
        if (fixed[y][x] === undefined) { m[y][x] = (((woven[i >> 3] ?? 0) >> (7 - (i & 7))) & 1) === 1 !== mask(x, y); i++ }
      }
    }
    format(m, n)
    return m.map((r) => r.map((on) => (on ? '1' : '0')).join(''))
  })
  return drawn.reduce((best, m) => (penalty(m) < penalty(best) ? m : best))
}

// How hard it is to read: long runs, squares, what looks like a corner, too much of one colour.
function penalty(rows: string[]) {
  const columns = rows.map((_, x) => rows.map((r) => r[x]).join('')); let p = 0, dark = 0
  for (const line of [...rows, ...columns]) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) p += run.length - 2
    for (let i = 0; i + 11 <= line.length; i++) { const s = line.slice(i, i + 11); if (s === '10111010000' || s === '00001011101') p += 40 }
  }
  rows.forEach((r, y) => { for (let x = 0; x < r.length; x++) { if (r[x] === '1') dark++; if (x && y && r[x] === r[x - 1] && r[x] === rows[y - 1][x] && r[x] === rows[y - 1][x - 1]) p += 3 } })
  return p + 10 * Math.floor(Math.abs(dark / rows.length ** 2 - 0.5) * 20)
}
