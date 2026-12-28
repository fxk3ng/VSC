import { test, expect } from '@playwright/test'
import { standFrom } from '../src/library'
import type { Shot } from '../src/measure'
import { roughly, ROOM, type Place } from '../src/placement'
import { Amounts, BANDS, middle, MOST, most, propose, reverb, SHORT, spotsOf, THINGS, verdict, volume, withThings } from '../src/reverb'
import { cornersOf, inside, shaped, turned } from '../src/roomShape'
import { button, Call, HERE, MADE, open, toTheCheck } from './assistant-mock'
import { Files, measurement } from './library-mock'
import { roomIr, Walls } from './room'

// How long the room sounds, and what furniture does about it.
const random = (seed: number) => () => { seed = (seed * 16807) % 2147483647; return seed / 1073741823.5 - 1 }
// Every octave fades at a speed of its own, with a direct sound far above and noise behind it.
const clean = new Map<string, Float32Array>()
function made(times: number[], o: { direct?: number; noise?: number; seed?: number } = {}): Shot {
  const fs = 16000, at = 0.05 * fs, r = random(100 + (o.seed ?? 1)), n = o.noise ?? 1e-3, key = `${times} ${o.seed}`
  if (!clean.has(key)) {
    const x = new Float32Array(0.65 * fs), r = random(o.seed ?? 1); clean.set(key, x)
    BANDS.forEach((f, b) => { for (let m = 0; m < 60; m++) { const w = 2 * Math.PI * f * 2 ** (r() * 0.5) / fs, p = Math.PI * r(), g = r() * 0.05 * Math.sqrt(f / 1000); for (let i = at; i < x.length; i++) x[i] += g * Math.sin(w * (i - at) + p) * Math.exp(-6.908 * (i - at) / fs / times[b]) } })
  }
  const ir = clean.get(key)!.map((v, i) => v + n * r() + (i === at ? o.direct ?? 7 : 0))
  return { rate: fs, ir, direct: at, noise: Float32Array.from({ length: 0.4 * fs }, () => n * r()), peak: 0.5, snrDb: 50, distortion: 0, at: 0, lag: 0 }
}
const several = (times: number[], o = {}) => reverb([1, 2, 3, 4, 5, 6].map((seed) => made(times, { ...o, seed })))

test.describe('calculation', () => {
  test('known decays are found, whatever the direct sound and the noise', () => {
    for (const times of [[0.9, 0.7, 0.6, 0.5, 0.45, 0.4], [0.3, 0.22, 0.2, 0.2, 0.18, 0.18], [1.5, 1.4, 1.3, 1.2, 1, 0.9]]) for (const o of [{}, { direct: 0, noise: 0 }, { noise: 0.004 }]) {
      const got = several(times, o), wrong = got.filter((v, i) => Math.abs(v - times[i]) > Math.max(0.025, (i < 2 ? 0.2 : 0.08) * times[i])); expect(wrong, `${times} ${JSON.stringify(o)}: ${got}`).toEqual([])      // few oscillations in the bass, so it scatters more
    }
    for (const noise of [0.1, 2]) expect(several([0.5, 0.5, 0.5, 0.5, 0.5, 0.5], { noise })).toEqual([0, 0, 0, 0, 0, 0])             // too much noise: no number rather than a wrong one
    expect(verdict([0, 0, 0, 0, 0, 0])).toBe('unknown'); expect(middle([0.9, 0.4, 0.4, 0.4, 0, 0.4])).toBeCloseTo(0.4)
  })

  test('the prediction, against a room of mirror images that knows nothing of the formula', () => {
    const fs = 12000, soft = 0.19, size = [4.1 * 2.5, 4.1 * 2.5, 5.2 * 2.5, 5.2 * 2.5, 5.2 * 4.1, 5.2 * 4.1]
    const shot = (walls: Walls, p: Place, side: number): Shot => { const h = roomIr(MADE, p, side, fs, { walls, until: 0.55 }), late = Math.round(Math.hypot(p.base / 2, p.seat, p.high - p.ear) / 100 / 343.4 * fs), at = 0.05 * fs; return { rate: fs, ir: Float32Array.from({ length: 0.65 * fs }, (_, i) => h[i - at + late] ?? 0), direct: at, noise: new Float32Array(0.4 * fs), peak: 0.5, snrDb: 60, distortion: 0, at: 0, lag: 0 } }
    // 1 m2 of this takes away 0.8 of the sound, where the wall took 0.19.
    const heard = (m2: number[]) => { const w = size.map((s, i) => Math.sqrt(1 - soft - (0.8 - soft) * m2[i] / s)) as Walls; return reverb([shot(w, HERE, 0), shot(w, { ...HERE, left: 130, base: 150, seat: 130 }, 1)]).slice(1, 5) }
    const before = heard([0, 0, 0, 0, 0, 0]), after = heard([4, 0, 2, 2, 6, 0]), one = heard([0, 0, 0, 0, 8, 0]), mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length
    const as = (a: Amounts, like: number) => { const t = [0, ...before, 0], k = (0.8 - soft) / like; return mean(withThings(t, MADE, Object.fromEntries(Object.entries(a).map(([q, n]) => [q, n * k]))).slice(1, 5)) }
    const plain = THINGS.map((q) => q.soak.slice(1, 5)).map(mean), of = (k: string) => plain[THINGS.findIndex((q) => q.kind === k)]
    const spread = 1 / (1 / mean(before) + 14 * (0.8 - soft) / (0.161 * volume(MADE)))
    // Floor, sides and front: within a tenth. All of it on the floor does less, and the formula says so, too, if not enough.
    const here = mean(withThings([0, ...before, 0], MADE, { rug: 6 * 0.61 / of('rug'), absorber: 4 * 0.61, curtain: 4 * 0.61 / of('curtain') }).slice(1, 5))
    expect(Math.abs(here / mean(after) - 1)).toBeLessThan(0.12); expect(mean(after)).toBeLessThan(0.72 * mean(before))
    expect(mean(one)).toBeGreaterThan(0.85 * mean(before)); expect(as({ rug: 8 }, of('rug'))).toBeGreaterThan(spread * 1.1)
  })

  test('proposals: they bring the room to where it is good, with what fits into it', () => {
    for (const t of [[0.9, 0.7, 0.6, 0.5, 0.45, 0.4], [0.55, 0.5, 0.5, 0.5, 0.5, 0.45], [0.5, 0.45, 0.7, 0.9, 0.9, 0.8], [0, 0.6, 0.6, 0.6, 0.6, 0.5], [0.9, 0.4, 0.35, 0.3, 0.3, 0.28]]) {
      const a = propose(t, ROOM), x = withThings(t, ROOM, a)
      expect(verdict(x), `${t} ${JSON.stringify(a)} ${x}`).toBe('good'); x.forEach((v, i) => expect(v).toBeLessThan(MOST[i] + 0.06)); expect(Math.min(...x.slice(1))).toBeGreaterThan(SHORT)
      for (const q of THINGS) expect(a[q.kind] ?? 0).toBeLessThanOrEqual(most(q, ROOM))
    }
    // Only the bass is too long: nothing that takes the treble alone.
    const bass = propose([0.9, 0.4, 0.35, 0.3, 0.3, 0.28], ROOM); expect(bass.panel).toBeGreaterThan(0); expect([bass.rug, bass.curtain]).toEqual([undefined, undefined])
    expect(propose([0.35, 0.35, 0.35, 0.35, 0.35, 0.35], ROOM)).toEqual({}); expect(propose([0.2, 0.15, 0.15, 0.15, 0.15, 0.15], ROOM)).toEqual({}); expect(verdict([0.2, 0.15, 0.15, 0.15, 0.15, 0.15])).toBe('dry')
    // A tiny and a huge room.
    for (const r of [{ ...ROOM, length: 220, width: 200 }, { ...ROOM, length: 1400, width: 900, height: 400 }]) expect(middle(withThings([1, 1, 1, 1, 1, 1], r, propose([1, 1, 1, 1, 1, 1], r)))).toBeLessThan(0.95)
  })

  test('the drawing: everything stands inside, in every shape', () => {
    const a = Object.fromEntries(THINGS.map((q) => [q.kind, q.most])) as Amounts
    for (const s of ['rect', 'L', 'T', 'U', 'cut'] as const) for (let n = 0, r = shaped({ ...ROOM, length: 560, width: 480 }, s); n < 4; n++, r = turned(r)) {
      const spots = spotsOf(r, roughly(r), a), c = cornersOf(r); expect(new Set(spots.map((q) => q.kind)).size, `${s} ${n}`).toBeGreaterThanOrEqual(4)
      for (const q of spots) for (const [i, k] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) expect(inside(c, q.x + i * (q.w / 2 - 1), q.y + k * (q.h / 2 - 1)), `${s} ${n} ${JSON.stringify(q)}`).toBe(true)
    }
  })

  test('the drawing: what is proposed does not stand in one another, only the rug lies under something', () => {
    for (const s of ['rect', 'L', 'T', 'U', 'cut'] as const) for (let n = 0, r = shaped(ROOM, s); n < 4; n++, r = turned(r)) for (const t of [[0.9, 0.7, 0.6, 0.6, 0.6, 0.55], [0.55, 0.5, 0.5, 0.5, 0.5, 0.45]]) {
      const a = propose(t, r), all = spotsOf(r, roughly(r), a), q = all.filter((x) => x.kind !== 'rug'); expect(new Set(all.map((x) => x.kind)), `${s} ${n}`).toEqual(new Set(Object.keys(a)))
      q.forEach((a, i) => q.slice(i + 1).forEach((b) => expect(Math.abs(a.x - b.x) < (a.w + b.w) / 2 - 1 && Math.abs(a.y - b.y) < (a.h + b.h) / 2 - 1, `${s} ${n} ${JSON.stringify([a, b])}`).toBe(false)))
    }
  })

  test('what is stored is checked', () => {
    expect(standFrom({ things: { of: 'x', a: { rug: 4, sofa: -1, shelf: 1e9, bed: 3, curtain: 'x' } } }).things).toEqual({ of: 'x', a: { rug: 4 } })
    expect(standFrom({ things: { a: { rug: 4 } } }).things).toBeUndefined(); expect(standFrom({}).things).toBeUndefined()
  })
})

const more = (n: string) => `More: ${n}`, less = (n: string) => `Less: ${n}`
test('in the assistant: a proposal, trying things out, and measuring again', async ({ page }) => {
  test.setTimeout(90_000)
  const calls: Call[] = [], state: any = { curves: [] }, o = { calls, state, real: { place: { ...HERE }, x: 0, y: 0 }, walls: [0.93, 0.93, 0.93, 0.93, 0.93, 0.93] as Walls, until: 0.6 }
  await open(page, o); await toTheCheck(page); await expect(button(page, '4 Furniture')).toBeDisabled()
  await button(page, 'Measure here').click(); await button(page, 'Keep this, next: furniture').click({ timeout: 40_000 })
  await expect(page.getByText(/^0\.\d\d s: too long for listening$/)).toBeVisible(); const says = page.getByRole('status').filter({ hasText: 'about' })
  await expect(says).toHaveText(/^0\.\d\d s → about 0\.3\d s$/); const first = await says.innerText(), marks = page.locator('.plan rect[stroke="#ffc53d"]'), shown = await marks.count(); expect(shown).toBeGreaterThan(2)
  // More of one thing, and it is stored. Back to the proposal, and to nothing.
  const free = page.locator('.things .step button:enabled').filter({ hasText: '+' }).first(), name = (await free.getAttribute('aria-label'))!
  await free.click(); await expect(says).not.toHaveText(first); await expect.poll(() => Object.keys(state.rooms?.mon?.things?.a ?? {}).length).toBeGreaterThan(2)
  await button(page, name.replace('More', 'Less')).focus(); await page.keyboard.press('Enter'); await expect(says).toHaveText(first)
  await button(page, 'Clear').click(); await expect(page.getByText('What would change it')).toBeVisible(); await expect(marks).toHaveCount(0); await expect(button(page, 'Clear')).toBeDisabled(); await expect(button(page, less('Thick rug'))).toBeDisabled()
  await button(page, more('Thick rug')).click(); await expect(page.getByRole('listitem').filter({ hasText: 'Thick rug' })).toContainText('2 m²'); await expect(marks).toHaveCount(1)
  await button(page, 'Use the proposal').click(); await expect(says).toHaveText(first); await expect(button(page, 'Use the proposal')).toBeDisabled()
  await expect(page.getByRole('row', { name: /^Measured/ }).getByRole('cell')).toHaveCount(6)
  for (const width of [420, 900]) { await page.setViewportSize({ width, height: 900 }); await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0) }
  await page.setViewportSize({ width: 1280, height: 900 })
  // Now it stands there: the new measurement counts, next to the one before.
  o.walls = [0.8, 0.9, 0.8, 0.8, 0.75, 0.93]
  await button(page, 'Measure again').click(); await expect(page.getByText(/^0\.\d\d s: good for listening$/)).toBeVisible({ timeout: 40_000 })
  await expect(page.locator('.mplot').getByText('Before')).toBeVisible(); await expect(page.getByText('What would change it')).toBeVisible(); await expect.poll(() => state.rooms.mon.trials.length).toBe(2); expect(state.rooms.mon.trials[1].rt).toHaveLength(6)
  await button(page, 'Next: measure around the seat').click(); await expect(page.getByRole('group', { name: 'Positions' })).toBeVisible()
})

test('from a stored measurement, with and without a drawing of the room', async ({ page }) => {
  const files: Files = new Map(), state: any = { curves: [] }
  files.set('Old one', measurement([0, 1].map((side) => made([0.9, 0.8, 0.7, 0.7, 0.7, 0.6], { seed: side + 1 }))))
  await open(page, { calls: [], files, state, real: { place: { ...HERE }, x: 0, y: 0 } })
  await page.getByRole('group', { name: 'Old one' }).getByRole('button', { name: 'Furniture' }).click()
  await expect(page.getByText(/^0\.(6|7)\d s: too long for listening$/)).toBeVisible(); await expect(page.getByText('The size of your room is not known')).toBeVisible(); await expect(page.getByText('in a room of 50 m³')).toBeVisible()
  // Trying things out does not make the assumed room yours.
  await button(page, 'Clear').click(); await button(page, more('Heavy curtain')).click(); await expect(page.getByRole('listitem').filter({ hasText: 'Heavy curtain' })).toContainText('2 m²')
  await expect(page.getByText('The size of your room is not known')).toBeVisible(); expect(state.rooms ?? {}).toEqual({})
  await button(page, 'Draw the room').click(); await page.getByLabel('Length in cm', { exact: true }).fill('800'); await page.keyboard.press('Enter'); await button(page, 'Close').click()
  await expect(page.getByText('in a room of 80 m³')).toBeVisible(); await expect(page.getByText('The size of your room is not known')).toHaveCount(0)
  await button(page, 'Close').click(); await expect(page.getByRole('heading', { name: 'Your measurements' })).toBeVisible()
})
