import { test, expect } from '@playwright/test'
import { deconvolve, Shot, Sweep } from '../src/measure'
import { BASS, calibrate, early, explain, holes, listen, Place, propose, ROOM, sideways, SOUND, suggest, uneven } from '../src/placement'
import { bassAt, bounces, Room, stands } from '../src/placement'
import { planModes } from '../src/roomModes'
import { area, cornersOf, gaps, mirrored, pushed, resized, shaped, shapeOf, sound, turned, walls } from '../src/roomShape'
import { standFrom } from '../src/library'
import { button, Call, FS, HERE, MADE, measure, open, PAIR, toTheCheck, type } from './assistant-mock'
import { Files, infoOf } from './library-mock'
import { More, recordRoom, roomIr } from './room'
import { levels, waves } from './waves'

// The assistant in a room that is calculated in another way (room.ts), with walls
// that differ. What it suggests is carried out there, and has to help.
const heard = (p: Place, o: Parameters<typeof recordRoom>[3] = {}, s = PAIR): Shot[] => deconvolve(recordRoom(s, MADE, p, { until: 0.4, noise: 1e-5, ...o }), s)

test.describe('calculation', () => {
  test('two loudspeakers in one recording: which one arrives first, whatever the latency', () => {
    const p = { ...HERE, left: 100 }
    for (const latency of [0.004, 0.15]) {
      const s = { ...PAIR, ratio: 1.00005 }, both = heard(p, { latency }, s), alone = deconvolve(recordRoom({ ...s, thenAt: 0 }, MADE, p, { until: 0.4, noise: 1e-5, latency, sides: [1] }), { ...s, thenAt: 0 })[0]
      expect(both).toHaveLength(2)
      expect(Math.abs(both[1].at - both[0].at)).toBeLessThan(2.1e-5)                                // equally far away; the simulation counts in whole samples
      const top = Math.max(...alone.ir.map(Math.abs)), off = Math.max(...alone.ir.map((v, i) => Math.abs(v - both[1].ir[i])))
      expect(off / top).toBeLessThan(0.02)                                                          // the first leaves no trace in the second
    }
    // 12 cm further to the left: the left one arrives earlier.
    const shifted = recordRoom(PAIR, MADE, HERE, { until: 0.02 }), late = recordRoom({ ...PAIR, thenAt: 0 }, MADE, HERE, { until: 0.02, sides: [1], latency: 0.02 + 17 / FS }), at = Math.round(1.8 * FS), first = recordRoom({ ...PAIR, thenAt: 0 }, MADE, HERE, { until: 0.02 })
    shifted.fill(0); first.forEach((v, i) => { shifted[i] += v }); late.forEach((v, i) => { if (at + i < shifted.length) shifted[at + i] += v })
    const [l, r] = deconvolve(shifted, PAIR)
    expect((r.at - l.at) * FS).toBeCloseTo(17, 1)
    expect(sideways(HERE, r.at - l.at, 0)).toBeCloseTo(-17 / FS * SOUND * 100 * Math.hypot(85, 160) / 170, 0)
    for (const [x, y] of [[-15, 15], [30, -15], [0, 15]]) expect(sideways(HERE, (Math.hypot(85 - x, 160 - y) - Math.hypot(85 + x, 160 - y)) / 100 / SOUND, y)).toBeCloseTo(x, 3)
  })

  test('the bass is explained, and a suggestion helps in the room itself', () => {
    const t = listen(heard(HERE), HERE, 'x'), fit = calibrate(MADE, [t]), moves = suggest(MADE, t, fit)
    expect(fit.trust).toBeGreaterThan(0.8); expect(fit.from).toBeGreaterThan(30); expect(fit.from).toBeLessThan(70)
    expect(moves.length).toBeGreaterThan(0)
    for (const m of moves) {
      expect(Math.abs(m.place.wall - HERE.wall)).toBeLessThanOrEqual(50); expect(Math.abs(m.place.wall + m.place.seat - 250)).toBeLessThanOrEqual(50)
      const after = uneven(listen(heard(m.place), m.place, 'x').bass, fit.from)
      expect(after).toBeLessThan(m.before - 0.5); expect(Math.abs(after - m.after)).toBeLessThan(1.2)
    }
    expect(suggest({ ...MADE, moveBoxes: 0 }, t, fit).every((m) => m.what === 'seat' && m.place.wall === HERE.wall && m.place.base === HERE.base)).toBe(true)
    expect(suggest({ ...MADE, moveBoxes: 0, moveSeat: 0 }, t, fit)).toEqual([])
    expect(holes(t, fit.from)[0].db).toBeLessThan(-6)
    // Something else than a room with these walls.
    const other = { ...t, bass: t.bass.map((c, k) => c.map((_, i) => 6 * Math.sin(i * 1.7 + k) + 5 * Math.sin(i * 0.61))) as typeof t.bass }
    expect(calibrate(MADE, [other]).trust).toBeLessThan(0.3)
  })

  test('the first proposal is a triangle in the middle that fits into the room', () => {
    for (const r of [ROOM, MADE, { ...ROOM, length: 250, width: 200 }, { ...ROOM, length: 1400, width: 900, height: 400 }, { ...ROOM, length: 300, width: 260, desk: true }]) {
      const p = propose(r)
      expect(Math.abs(2 * p.left + p.base - r.width)).toBeLessThanOrEqual(1); expect(p.wall).toBeGreaterThanOrEqual(r.depth + 5); expect(p.wall + p.seat).toBeLessThan(r.length - 30)
      const a = 2 * Math.atan(p.base / 2 / p.seat) * 180 / Math.PI
      expect(a).toBeGreaterThan(50); expect(a).toBeLessThan(70)
    }
  })

  test('any outline: the resonances are those of the literature, and the bass is that of a wave in this room', () => {
    // Laplacian with hard walls on an L of three squares: M. Dauge's benchmark.
    const p = planModes([[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]], 2, 2, 1e4)
    ;[0, 1.47562182408, 3.53403136678, 9.86960440109, 9.86960440109, 11.3894793979].forEach((v, i) => expect(Math.abs(Math.sqrt(p.kx[i] + p.ky[i]) - Math.sqrt(v))).toBeLessThan(0.01))
    const room = shaped({ ...ROOM, length: 520, width: 460 }, 'L'), at = { wall: 100, left: 80, base: 160, seat: 170, high: 110, ear: 120 }, smooth = (x: number[]) => x.map((_, i) => { const q = x.slice(Math.max(0, i - 2), i + 3); return 10 * Math.log10(q.reduce((t, v) => t + v, 0) / q.length) })
    const off = (r: Room) => Math.sqrt([0, 1].reduce((sum, side) => {
      const real = smooth(levels(waves(room, at, side, { grid: 0.115, seconds: 0.45 }), BASS).map((v) => v.re ** 2 + v.im ** 2)), d = bassAt(r, at)[side].map((v, i) => v - real[i]).filter((_, i) => BASS[i] < 180), m = d.reduce((t, v) => t + v, 0) / d.length
      return sum + d.reduce((t, v) => t + (v - m) ** 2, 0) / d.length / 2
    }, 0))
    expect(off(room)).toBeLessThan(1); expect(off({ ...room, corners: [] })).toBeGreaterThan(2)     // a rectangle around it would be something else
  })

  test('outlines: turning, pushing and typing keep them whole, proposals fit inside', () => {
    for (const s of ['rect', 'L', 'T', 'U', 'cut'] as const) for (let n = 0, r = shaped({ ...ROOM, length: 560, width: 480 }, s); n < 4; n++, r = turned(r)) {
      expect(sound(cornersOf(r))).toBe(true); expect(shapeOf(r)).toBe(s); expect(area(cornersOf(r))).toBeCloseTo(area(cornersOf(shaped({ ...ROOM, length: 560, width: 480 }, s))), 3)
      expect(cornersOf(mirrored(mirrored(r))).map(String).sort()).toEqual(cornersOf(r).map(String).sort())
      if (n % 2 === 0) { const p = propose(r), g = gaps(r, p); expect(stands(r, p)).toBe(true); expect(Math.abs(g.left - g.right)).toBeLessThan(60) }
      for (const w of walls(r).filter((x) => x.straight)) {
        const a = resized(r, w.i, w.size + 30).room; expect(walls(a)[w.i].size).toBe(w.size + 30); expect(sound(cornersOf(a))).toBe(true)
        for (const d of [-40, 25, -2000, 5000]) { const b = pushed(r, w.i, d).room; expect(sound(cornersOf(b))).toBe(true); expect(Math.min(...cornersOf(b).flat())).toBe(0) }
      }
    }
    // What the outside measures is kept when an inner wall gets its length.
    const l = shaped(ROOM, 'L'), inner = resized(l, 2, 200).room
    expect([walls(inner)[0].size, walls(inner)[5].size, walls(inner)[2].size, walls(inner)[4].size]).toEqual([400, 500, 200, 200])
  })

  test('a wall behind a corner reflects nothing', () => {
    // Loudspeakers in the upper part, the seat too: the lower right wall is out of sight for the left one.
    const room = shaped({ ...ROOM, length: 600, width: 500 }, 'L'), p = { wall: 60, left: 160, base: 180, seat: 150, high: 120, ear: 120 }
    const all = bounces(room, p, 0), rect = bounces({ ...room, corners: [] }, p, 0)
    expect(rect.map((b) => b.surface).sort()).toEqual(['back', 'ceiling', 'floor', 'front', 'left', 'right'])
    expect(all.filter((b) => b.surface === 'right').map((b) => Math.round(b.at[1] * 100))).toEqual([500])
    for (const b of all.filter((x) => ['back', 'left', 'right', 'front'].includes(x.surface))) expect(walls(room).some((w) => Math.abs((w.b[0] - w.a[0]) * (b.at[0] * 100 - w.a[1]) - (w.b[1] - w.a[1]) * (b.at[1] * 100 - w.a[0])) < 1)).toBe(true)
  })

  test('a room stored by the first version is a rectangle, and a damaged outline is left out', () => {
    const old = { length: 640, width: 390, height: 250, desk: false, depth: 25, moveBoxes: 50, moveSeat: 50 }
    expect(standFrom({ room: old, place: null, trials: [] })).toEqual({ room: { ...old, corners: [] }, place: null, trials: [] })
    expect(standFrom({ room: { ...old, corners: [[0, 0], [100, 0], ['x', 5], [0, 300]] } }).room.corners).toEqual([])
    const l = shaped({ ...ROOM, length: 640, width: 390 }, 'L'); expect(standFrom(JSON.parse(JSON.stringify({ room: l }))).room).toEqual(l)
  })

  test('reflections are found and named', () => {
    const of = (o: More, room = MADE) => { const h = roomIr(room, HERE, 0, FS, { until: 0.03, ...o }), at = Math.round(Math.hypot(1.6, 0.85, 0.08) / SOUND * FS), ir = new Float32Array(2400 + h.length); ir.set(h, 2400); return early({ rate: FS, ir: ir.slice(at), direct: 2400 } as Shot) }
    const named = (e: ReturnType<typeof early>, room = MADE) => explain(room, { place: HERE, date: '', mic: '', bass: [[], [], []], later: 0, louder: 0, early: e.map((x) => ({ side: 0, ...x })) }).map((f) => f.from?.surface)
    const quiet = 0.02
    expect(of({ walls: [quiet, quiet, quiet, quiet, quiet, quiet] })).toEqual([])
    expect(named(of({ walls: [quiet, quiet, 0.9, quiet, quiet, quiet] }))).toEqual(['left'])
    expect(named(of({ walls: [quiet, quiet, quiet, quiet, quiet, 0.9] }))).toEqual(['ceiling'])
    expect(named(of({ walls: [quiet, quiet, quiet, quiet, quiet, quiet], desk: 0.8 }), { ...MADE, desk: true })).toEqual(['desk'])
  })
})

test('from the room to the finished measurement, with a move that helps', async ({ page }) => {
  test.setTimeout(120_000)
  const calls: Call[] = [], files: Files = new Map(), state: any = { curves: [] }, real = { place: { ...HERE }, x: 0, y: 0 }
  await open(page, { calls, files, state, real })
  await expect(page.getByText('The setup assistant finds good places')).toBeVisible()
  await button(page, 'Setup assistant').click()
  await expect(button(page, '3 Check')).toBeDisabled()
  await expect(page.getByText('A good start for this room')).toBeVisible()
  await type(page, 'Left wall to left loudspeaker', 50)
  await expect(page.getByText(/\d+ cm too far to the left/)).toBeVisible(); await expect(page.getByText('Dashed: the proposal.')).toBeVisible()
  await type(page, 'Left wall to left loudspeaker', 900)                                           // stops at the wall
  await expect.poll(async () => +(await measure(page, 'Left wall to left loudspeaker').inputValue())).toBeLessThan(400); await expect(button(page, 'Next: microphone')).toBeEnabled()
  await button(page, 'Use the proposal').click()
  await expect(page.getByText('Centred between the side walls')).toBeVisible()
  await button(page, 'Close').click(); await toTheCheck(page)

  await button(page, 'Measure here').click()
  await expect(button(page, 'Try this').first()).toBeVisible({ timeout: 40_000 })
  expect(calls.filter((c) => c.path === '/api/measure/start').at(-1)!.body).toMatchObject({ channel: 0, then: 1 })
  await expect(page.getByText('Equally far away')).toBeVisible()
  await expect(page.getByText(/Missing: \d+ Hz/)).toBeVisible()
  await expect(page.getByText(/Probably (the floor|the ceiling|a wall|the wall)/).first()).toBeVisible()
  await page.setViewportSize({ width: 420, height: 900 })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  await page.setViewportSize({ width: 1280, height: 720 })

  // Do as it says, in the room of the test.
  await button(page, 'Try this').first().click()
  await expect(page.getByText(/^Move (the loudspeakers|your seat)/)).toBeVisible()
  await expect.poll(() => state.rooms?.mon?.trials.length).toBe(1)
  const of = async (name: string) => +(await page.locator('.plan').getByTitle(name, { exact: true }).innerText())
  const [wall, base, left, seat] = [await of('Wall to front of the loudspeakers'), await of('Between the loudspeakers'), await of('Left wall to left loudspeaker'), await of('Loudspeakers to your ears')]
  expect([wall, base, seat]).not.toEqual([HERE.wall, HERE.base, HERE.seat])
  real.place = { ...HERE, wall, base, left, seat }
  await button(page, 'Done, measure again').click()
  await expect(page.getByText(/^Better: /)).toBeVisible({ timeout: 40_000 })
  await expect(page.getByRole('row').filter({ hasText: 'now, best' })).toBeVisible()
  await expect.poll(() => state.rooms.mon.trials.length).toBe(2)

  // Another view and a restart leave it where it was.
  await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Apps' }).click()
  await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Measure', exact: true }).click()
  await expect(page.getByText(/^Better: /)).toBeVisible({ timeout: 20_000 })

  // The positions: the first one is there already, the others are checked by which loudspeaker arrives first.
  await button(page, 'Keep this, next: furniture').click()
  await expect(page.getByText(/^0\.\d\d s: /)).toBeVisible(); await button(page, 'Next: measure around the seat').click()
  const spot = (n: number) => page.getByRole('group', { name: 'Positions' }).getByRole('button', { name: new RegExp(`^Position ${n}\\b`) })
  await expect(spot(1)).toHaveAccessibleName('Position 1, measured')
  await expect.poll(() => [...files.keys()]).toEqual(['Desk speakers']); await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByText('Position 2 of 9: move the microphone 15 cm to the left and 15 cm towards the loudspeakers')).toBeVisible()
  real.x = 15; real.y = 15                                                                          // the wrong side
  await button(page, 'Measure position 2').click()
  await expect(page.getByText(/Position 2: microphone about (29|30|31) cm too far to the right/)).toBeVisible({ timeout: 30_000 })
  real.x = -15
  await button(page, 'Measure position 2 again').click()
  await expect(spot(2)).toHaveAccessibleName('Position 2, measured', { timeout: 30_000 })
  await expect(page.getByText('Position 3 of 9: move the microphone 15 cm to the right')).toBeVisible()
  await page.getByRole('group', { name: 'Where you listen' }).getByRole('button', { name: 'Quick' }).click()
  await expect(page.getByText('Position 2 of 3')).toBeVisible()
  expect(infoOf(files.get('Desk speakers')!).places).toEqual(['0,0', '-15,15'])
  await button(page, 'Use this measurement').click()
  await expect(page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name: /^Room/ })).toContainText('Desk speakers, room')

  await page.reload(); await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Measure', exact: true }).click()
  await button(page, 'Setup assistant').click()
  await expect(page.getByText('Tried so far')).toBeVisible({ timeout: 20_000 })                      // what was tried is stored by the engine
  await expect(page.getByLabel('Name of the measurement')).toHaveCount(0)
})

test('loudspeakers without bass, and one that is further away', async ({ page }) => {
  test.setTimeout(60_000)
  const real = { place: { ...HERE }, x: -8, y: 0 }
  await open(page, { calls: [], real, low: 190 }); await toTheCheck(page)
  await button(page, 'Measure here').click()
  await expect(page.getByText(/These loudspeakers play from about \d+ Hz on/)).toBeVisible({ timeout: 40_000 })
  await expect(page.getByText(/The right loudspeaker is \d+ cm further away/)).toBeVisible()
  await expect(button(page, 'Try this')).toHaveCount(0)
})

test('nothing may move: no suggestion, and no praise for a place with holes', async ({ page }) => {
  test.setTimeout(60_000)
  await open(page, { calls: [], real: { place: { ...HERE }, x: 0, y: 0 } }); await toTheCheck(page)
  await button(page, 'Measure here').click()
  await expect(button(page, 'Try this').first()).toBeVisible({ timeout: 40_000 })
  await button(page, '1 Room').click()
  for (const what of ['Loudspeakers can move, in cm', 'The seat can move, in cm']) { await page.getByLabel(what).fill('0'); await page.getByLabel(what).blur() }
  await button(page, '3 Check').click()
  await expect(page.getByText(/the bass still has holes/)).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('This is a good place')).toHaveCount(0); await expect(button(page, 'Try this')).toHaveCount(0)
})

test('the room is drawn: shapes, typed numbers, dragging, and back', async ({ page }) => {
  test.setTimeout(60_000)
  const state: any = { curves: [], rooms: { mon: { room: { length: 640, width: 390, height: 250, desk: false, depth: 25, moveBoxes: 50, moveSeat: 50 }, place: null, trials: [] } } }, room = () => state.rooms.mon.room, place = () => state.rooms.mon.place
  await page.setViewportSize({ width: 1280, height: 1100 })
  await open(page, { calls: [], real: { place: { ...HERE }, x: 0, y: 0 }, state })
  await button(page, 'Setup assistant').click()
  await expect(measure(page, 'Length')).toHaveValue('640'); await expect(measure(page, 'Width')).toHaveValue('390')           // stored by the first version
  await button(page, 'L-shape').click()
  await expect(page.getByLabel(/^Wall \d in cm$/)).toHaveCount(6)
  await type(page, 'Wall 3', 150); await type(page, 'Wall 2', 300)
  await expect.poll(() => room().corners).toEqual([[0, 0], [390, 0], [390, 300], [240, 300], [240, 640], [0, 640]])
  await measure(page, 'Wall 1').fill('9'); await page.keyboard.press('Escape'); await expect(measure(page, 'Wall 1')).toHaveValue('390')
  await button(page, 'Turn').click(); await expect.poll(() => [room().width, room().length]).toEqual([640, 390])
  await button(page, 'Undo').click(); await expect.poll(() => [room().width, room().length]).toEqual([390, 640])

  // The right wall of the upper part, 40 cm outwards; at another size of the view, too.
  const plan = page.locator('.plan svg').first(), drag = async (x: number, y: number, dx: number, dy: number) => {
    const b = (await plan.boundingBox())!
    const k = await plan.evaluate((el) => { const p = el.querySelector('path[stroke-width="4"]') as SVGPathElement, z = el.getBoundingClientRect().width / el.clientWidth, q = p.getBBox(); return { x: q.x * z, y: q.y * z, w: q.width * z, h: q.height * z } }), s = k.w / room().width
    const from = [b.x + k.x + x * s, b.y + k.y + y * s]
    await page.mouse.move(from[0], from[1]); await page.mouse.down(); await page.mouse.move(from[0] + dx * s / 2, from[1] + dy * s / 2, { steps: 3 }); await page.mouse.move(from[0] + dx * s, from[1] + dy * s, { steps: 3 }); await page.mouse.up()
  }
  await drag(390, 270, 40, 0); await expect.poll(() => room().width).toBe(430)
  await button(page, 'Larger').click(); await drag(120, 640, 0, -60); await expect.poll(() => room().length).toBe(580)
  await expect(page.getByText('A good start for this room')).toBeVisible(); expect(place()).toBeNull()

  // Typed, but not confirmed when a wall is grabbed: both count.
  await measure(page, 'Wall 5').fill('260'); await drag(120, 580, 0, 20)
  await expect.poll(() => [room().length, Math.max(...room().corners.filter((c: number[]) => c[1] === room().length).map((c: number[]) => c[0]))]).toEqual([600, 260])
  await button(page, 'Undo').click(); await expect.poll(() => room().length).toBe(580); await button(page, 'Undo').click(); await expect(measure(page, 'Wall 5')).toHaveValue('240')

  // The right loudspeaker outwards: the left one follows, the seat stays.
  await page.waitForTimeout(900)
  const v = async (n: string) => +(await measure(page, n).inputValue()), wall = await v('Wall to front of the loudspeakers'), base = await v('Between the loudspeakers'), left = await v('Left wall to left loudspeaker'), seat = await v('Loudspeakers to your ears')
  await drag(left + base, wall - 8, 10, 20)
  await expect.poll(() => place()).toMatchObject({ base: base + 20, left: left - 10, wall: wall + 20, seat: seat - 20 })
  await drag(left + base / 2, wall + seat, 0, 30); await expect.poll(() => place().seat).toBe(seat + 10)
  await button(page, 'Undo').click(); await button(page, 'Undo').click(); await expect.poll(() => place()).toBeNull()

  await page.setViewportSize({ width: 420, height: 900 })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  await page.reload(); await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Measure', exact: true }).click(); await button(page, 'Setup assistant').click()
  await expect(button(page, 'L-shape')).toHaveAttribute('aria-pressed', 'true'); await expect(measure(page, 'Wall 1')).toHaveValue('430')
})
