import { test, expect, type Page } from '@playwright/test'
import { roomIr } from './room'
import { infoOf, library, type Files } from './library-mock'
import type { Room } from '../src/placement'
import { fft, sweepAt, type Sweep } from '../src/measure'
import { type Band, computeCoeffs, type FilterType, intToType } from '../src/dsp'

// Many loudspeakers from the measurement to the correction. The engine is made up here, but it plays:
// each loudspeaker and subwoofer stands somewhere in a room, and what the microphone picks up goes
// through crossover, levels, delays and EQ just as they were set.
const FS = 48000, N = 2 ** 17, C = 343.4, ROOM = { length: 600, width: 400, height: 250 } as Room, SEAT = [350, 200, 120]
type Unit = { at: [number, number, number]; gain?: number; filters: [FilterType, number][] }
const BOX: Unit['filters'] = [['highpass', 45]], SUB: Unit['filters'] = [['highpass', 25], ['lowpass', 250]]
// By channel: left, right, a small centre, two subwoofers at the front wall and two at the back wall.
const UNITS: Unit[] = [{ at: [60, 90, 110], filters: BOX }, { at: [60, 310, 110], gain: 0.7, filters: BOX }, { at: [30, 200, 90], gain: 1.2, filters: [['highpass', 100], ['highpass', 100]] },
  ...([[10, 100], [10, 300], [590, 100], [590, 300]] as const).map(([x, y]): Unit => ({ at: [x, y, 125], gain: 0.6, filters: SUB }))]
type Spec = { re: Float64Array; im: Float64Array }                                   // at k * FS / N, up to the middle
const spec = (): Spec => ({ re: new Float64Array(N / 2 + 1), im: new Float64Array(N / 2 + 1) })
const biquad = (type: FilterType, f: number, g = 0, q = Math.SQRT1_2) => {
  const c = computeCoeffs(type, f, g, q, FS)
  return (w: number) => { const x = Math.cos(w), y = -Math.sin(w), x2 = 2 * x * x - 1, y2 = 2 * x * y, a = c.b0 + c.b1 * x + c.b2 * x2, b = c.b1 * y + c.b2 * y2, p = 1 + c.a1 * x + c.a2 * x2, r = c.a1 * y + c.a2 * y2, d = p * p + r * r; return [(a * p + b * r) / d, (b * p - a * r) / d] }
}
const times = (s: Spec, h: (w: number, k: number) => number[]) => { for (let k = 0; k <= N / 2; k++) { const [a, b] = h(2 * Math.PI * k / N, k), r = s.re[k] * a - s.im[k] * b; s.im[k] = s.re[k] * b + s.im[k] * a; s.re[k] = r } return s }
const wait = (ms: number, gain: number) => (w: number) => { const p = w * FS * ms / 1000; return [gain * Math.cos(p), -gain * Math.sin(p)] }
const arrives = new Map<string, Spec>()                                              // from a channel to a position of the microphone
function ofUnit(ch: number, place: number): Spec {
  const key = `${ch} ${place}`, known = arrives.get(key), u = UNITS[ch]
  if (known) return known
  const mic = [SEAT[0], SEAT[1] + [0, -15, 15][place], SEAT[2]], re = new Float64Array(N), im = new Float64Array(N)
  re.set(roomIr(ROOM, { wall: u.at[0], left: u.at[1], high: u.at[2], base: 2 * (mic[1] - u.at[1]), seat: mic[0] - u.at[0], ear: mic[2] } as any, 0, FS, { until: 0.45 })); fft(re, im)
  const s = { re: re.slice(0, N / 2 + 1), im: im.slice(0, N / 2 + 1) }
  for (const [type, f] of u.filters) times(s, biquad(type, f))
  times(s, () => [u.gain ?? 1, 0]); arrives.set(key, s); return s
}
// Plays each of these one after the other, and records.
function record(s: Sweep, ways: Spec[]): Float32Array {
  const re = new Float64Array(N), im = new Float64Array(N), out = new Float32Array(Math.round((0.6 + s.starts![ways.length - 1] + s.seconds + 1.6) * FS))
  for (let i = 0; i < s.seconds * FS; i++) re[i] = 0.12 * sweepAt(i / FS, s)
  fft(re, im)
  ways.forEach((h, turn) => {
    const a = new Float64Array(N), b = new Float64Array(N), from = Math.round((0.62 + s.starts![turn]) * FS)
    for (let k = 0; k <= N / 2; k++) { a[k] = (re[k] * h.re[k] - im[k] * h.im[k]) / N; b[k] = (re[k] * h.im[k] + im[k] * h.re[k]) / N; if (k && k < N / 2) { a[N - k] = a[k]; b[N - k] = -b[k] } }
    fft(a, b, true); for (let i = 0; i < N && from + i < out.length; i++) out[from + i] += a[i]
  })
  let seed = 1; return out.map((v) => { seed = (seed * 16807) % 2147483647; return v + 1e-5 * (seed / 1073741823.5 - 1) })
}

const ROLES = ['L', 'R', 'C', 'Sub', 'Ls', 'Rs', 'Lb', 'Rb', 'Tl', 'Tr'], ALL: Record<string, number[]> = { L: [1], R: [2], C: [3], Sub: [4, 5, 6, 7] }
async function open(page: Page, WIRES: Record<string, number[]> = ALL, now = 'multichannel') {
  const files: Files = new Map(), lib = library(files), calls: { path: string; body: any }[] = []
  const speakers: any[] = ROLES.map((role) => ({ role, wires: WIRES[role] ?? [], level: 0, phase: false, distance: 200, cut: -1, placed: !!WIRES[role] })), subs: any[] = WIRES.Sub.map((channel) => ({ channel, level: 0, delay: 0, phase: false, back: false }))
  const outs = Array.from({ length: 8 }, (_, i) => ({ channel: i + 1, plays: Object.keys(WIRES).filter((r) => WIRES[r].includes(i + 1)) })), setup: any = { upmix: !!WIRES.C, layout: WIRES.C ? '3' : '2', sub: true, centre: 1, surround: 1, even: false, crossover: 80, solo: null, delayMs: 0 }
  const state = () => ({ ...setup, mode: now, outputs: 8, shared: false, custom: true, bus: ['L', 'R', WIRES.C ? 'C' : null, 'Sub'], outs, speakers, subs })
  let eq: any = { global: [], channels: [], trimDb: 0, label: '' }, room: any = { global: [], channels: [], trimDb: 0, on: true, label: '' }, status: any = { state: 'idle', id: 0 }, raw = Buffer.alloc(0), full = 0
  // As the engine does it: crossover, then level, polarity and delay of each output, then the two stages of the EQ.
  const signal = (role: string): Spec => {
    const all = spec(), of = (r: string) => speakers.find((s) => s.role === r), cut = of(role).cut < 0 ? setup.crossover : of(role).cut, far = Math.max(...Object.keys(WIRES).map((r) => of(r).distance))
    const play = (ch: number, s: any, type: FilterType, extra = { level: 0, delay: 0, phase: false }, share = 1) => {
      const h = ofUnit(ch - 1, 0), x = times({ re: h.re.slice(), im: h.im.slice() }, wait((far - s.distance) / 100 / C * 1000 + extra.delay, (s.phase !== extra.phase ? -1 : 1) * 10 ** ((s.level + extra.level) / 20) / Math.sqrt(share)))
      if (cut) { times(x, biquad(type, cut)); times(x, biquad(type, cut)) }
      const bands: Band[] = [...eq.global, ...(eq.channels[ch - 1] ?? []), ...room.global, ...(room.channels[ch - 1] ?? [])]
      for (const b of bands) times(x, biquad(intToType(b.type as never), b.frequency, b.gainDb, b.q))
      for (let k = 0; k <= N / 2; k++) { all.re[k] += x.re[k]; all.im[k] += x.im[k] }
    }
    play(WIRES[role][0], of(role), 'highpass')
    if (cut) for (const s of subs) play(s.channel, of('Sub'), 'lowpass', { ...s, level: s.level + (role === 'C' && setup.upmix ? 3.01 : 0) }, subs.length)      // the upmix takes the centre from left and right
    return times(all, () => [10 ** ((eq.trimDb + room.trimDb) / 20), 0])
  }
  const kept = { device: 'ifc', deviceName: '', label: '' }, listening = { now, headphones: kept, loudspeakers: kept, multichannel: kept }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any, code = 200) => route.fulfill({ status: code, json: d }), post = route.request().method() === 'POST', body = post && path !== '/api/measurements/file' ? route.request().postDataJSON() : null
    if (await lib(route, body)) return
    if (post) {
      calls.push({ path, body })
      if (path === '/api/eq') { eq = body; room = body.room ?? room }
      if (path === '/api/eq/room') room = body
      if (path === '/api/speakers') {
        const { speakers: some, subs: few, ...rest } = body; Object.assign(setup, rest)
        for (const s of some ?? []) Object.assign(speakers.find((x) => x.role === s.role), s)
        for (const s of few ?? []) Object.assign(subs.find((x) => x.channel === s.channel), s)
        return json(state())
      }
      if (path === '/api/measure/start') {
        const n = body.signals?.length ?? body.channels?.length ?? 1, s: Sweep = { inRate: FS, ratio: 1, f1: 15, f2: 22000, seconds: 1.4, levelDb: body.levelDb, starts: Array.from({ length: n }, (_, i) => 1.5 * i) }
        const place = body.channels ? full++ : 0
        raw = Buffer.from(record(s, body.signals ? body.signals.map(signal) : (body.channels ?? [body.channel]).map((i: number) => ofUnit(i, place))).buffer)
        status = { ...s, state: 'done', id: status.id + 1, progress: 1, error: '' }; return json(status)
      }
      return json({})
    }
    if (path === '/api/speakers') return json(state())
    if (path === '/api/measure') return json(status)
    if (path === '/api/measure/recording') return route.fulfill({ body: raw, contentType: 'application/octet-stream' })
    if (path === '/api/eq') return json({ ...eq, room, numChannels: 8, preset: eq.label ?? '' })
    if (path === '/api/output-profile') return json({ device: 'ifc', preset: eq.label ?? '', bus: state().bus, outs, listening })
    if (path === '/api/output-devices') return json({ current: 'ifc', devices: [{ uid: 'ifc', name: 'Interface', channels: 8 }] })
    if (path === '/api/input-devices') return json({ current: '', active: false, devices: [{ uid: 'umik', name: 'UMIK-1', inputChannels: 1 }] })
    if (path === '/api/audio-settings') return json({ sampleRate: FS, bufferSize: 512, sampleRates: [FS], bufferSizes: [512] })
    if (path === '/api/routing') return json({ master: 1, inputs: [], outputs: [], numInputs: 0, matrix: [], numOutputs: 4 })
    return json({})
  })
  await page.goto('/'); await page.waitForLoadState('networkidle')
  return { calls, files, state, eq: () => ({ eq, room }), of: (path: string) => calls.filter((c) => c.path === path).map((c) => c.body) }
}
const view = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true }).click()

test('all loudspeakers: measured in one go, set up, the bass absorbed, and corrected', async ({ page }) => {
  test.setTimeout(60_000)
  const errors: string[] = []; page.on('pageerror', (x) => errors.push(x.message))
  const e = await open(page)
  await view(page, 'Measure'); await page.getByRole('button', { name: 'New measurement' }).click()
  await page.getByLabel('Measurement microphone').selectOption('umik'); await page.getByLabel('Find the level by itself').uncheck()
  await page.getByRole('button', { name: 'Quick', exact: true }).click(); await expect(page.getByText(/7 loudspeakers/).first()).toBeVisible()
  for (const n of [1, 2, 3]) { await page.getByRole('button', { name: `Measure position ${n}` }).click(); await expect(page.getByRole('group', { name: 'Positions' }).getByRole('button', { name: new RegExp(`^Position ${n}\\b`) })).toHaveAccessibleName(`Position ${n}, measured`, { timeout: 8_000 }) }
  expect(e.of('/api/measure/start').map((b) => [b.channels, b.throughEq])).toEqual(Array(3).fill([[0, 1, 2, 3, 4, 5, 6], false]))
  const [name, file] = [...e.files][0]; expect(infoOf(file).who).toEqual([['L', 1], ['R', 2], ['C', 3], ['Sub', 4], ['Sub', 5], ['Sub', 6], ['Sub', 7]].map(([role, channel]) => ({ role, channel })))

  // It leads to the loudspeakers, not to the correction.
  await page.getByRole('button', { name: 'Use this measurement' }).click()
  const panel = page.getByRole('region', { name: 'From a measurement' }); await expect(panel).toBeVisible()
  const way = (n: string) => panel.getByRole('row').filter({ hasText: n }), pick = (n: string) => way(n).getByRole('button', { name: n })
  await expect(way('All seats alike')).toContainText('dB', { timeout: 15_000 }); await expect(way('Absorb')).toContainText('Needs subwoofers in front and behind you')
  expect(e.of('/api/speakers')).toEqual([])                                                    // nothing is changed before a click
  for (const n of ['Subwoofer 3', 'Subwoofer 4']) await panel.getByRole('button', { name: n, exact: true }).click()
  await expect(way('Absorb')).toContainText('ms', { timeout: 15_000 })
  const figures = async (n: string) => (await way(n).getByRole('cell').allTextContents()).map(parseFloat), [same, taken] = [await figures('Same signal'), await figures('Absorb')]
  expect(taken[1]).toBeLessThan(0.7 * same[1])                                                 // dies away sooner
  await pick('Absorb').click(); await expect(pick('Absorb')).toHaveAttribute('aria-pressed', 'true'); await expect(pick('Same signal')).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => e.state().subs.map((s: any) => s.phase)).toEqual([false, false, true, true])
  const u = e.state(), of = (r: string) => u.speakers.find((s: any) => s.role === r), true_ = (ch: number) => Math.hypot(...UNITS[ch].at.map((v, i) => v - SEAT[i]))
  // Typed: 2 m to the left one. The others are as much further away as they are in the room.
  for (const [r, ch] of [['R', 1], ['C', 2]] as const) expect(Math.abs(of(r).distance - of('L').distance - (true_(ch) - true_(0))), r).toBeLessThanOrEqual(3)
  expect(Math.abs(of('L').level - of('R').level + 3.1)).toBeLessThan(0.6); expect(of('C').cut).toBeGreaterThan(90)
  expect(Math.abs(u.subs[2].delay - 580 / C * 10)).toBeLessThan(1.5); expect(u.subs[2].level).toBeLessThanOrEqual(0)

  // One step back, and again.
  await page.getByRole('button', { name: 'Undo' }).click(); await expect.poll(() => e.state().subs.map((s: any) => s.phase)).toEqual([false, false, false, false]); await expect(pick('Absorb')).toHaveAttribute('aria-pressed', 'false')
  await pick('Absorb').click(); await expect(panel.getByRole('button', { name: 'These settings are in use' })).toBeVisible()
  await panel.getByRole('button', { name: 'Correct with EQ' }).click()

  // The correction: each loudspeaker has its own, and all subwoofers the same.
  await expect(page.getByRole('group', { name: 'Compare by ear' }).getByRole('button', { name: 'Neutral' })).toHaveAttribute('aria-pressed', 'true', { timeout: 8_000 })
  await expect.poll(() => e.eq().room.channels.length).toBe(7)
  const { eq, room } = e.eq()
  expect(eq.label).toContain(name); expect(eq.channels).toHaveLength(7); expect(eq.channels.slice(3)).toEqual([[], [], [], []])       // below 300 Hz it is all left to the room
  const plain = (l: Band[]) => l.map(({ frequency, gainDb, q }) => [frequency, gainDb, q])
  expect(room.global).toEqual([]); expect(plain(room.channels[4])).toEqual(plain(room.channels[3])); expect(plain(room.channels[6])).toEqual(plain(room.channels[3]))
  expect(room.channels[3].every((b: Band) => b.frequency < 200)).toBe(true); expect(room.channels[0].every((b: Band) => b.frequency > 65)).toBe(true)
  const shown = page.getByRole('group', { name: 'Shown' }); await expect(shown.getByRole('button')).toHaveText(['All', 'Left', 'Right', 'Centre']); await shown.getByRole('button', { name: 'Centre' }).click()

  // And what arrives is what was calculated: through crossover, subwoofers, delays and all filters.
  await page.getByRole('button', { name: 'Check at position 1' }).click()
  const said = page.getByText(/to within ([\d.]+) dB/); await expect(said).toBeVisible({ timeout: 8_000 })
  expect(e.of('/api/measure/start').at(-1)).toMatchObject({ signals: ['L', 'R', 'C'], throughEq: true })
  expect(parseFloat((await said.textContent())!.match(/to within ([\d.]+) dB/)![1])).toBeLessThan(0.7)

  // After a restart it is still known. With another setup it says that the correction was made for something else.
  const part = (name: RegExp) => page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name }).click()
  const reopen = async () => { await page.reload(); await page.waitForLoadState('networkidle'); await view(page, 'EQ'); await part(/^Loudspeaker/); await page.getByRole('tab', { name: 'Measurement' }).click() }
  const neutral = page.getByRole('group', { name: 'Compare by ear' }).getByRole('button', { name: 'Neutral' }), since = page.getByText('You changed the setup of the loudspeakers since')
  await reopen(); await expect(neutral).toHaveAttribute('aria-pressed', 'true', { timeout: 8_000 }); await expect(since).toHaveCount(0)
  e.state().speakers[0].cut = 200; e.state().speakers[3].level -= 6; const old = JSON.stringify(e.eq().room.channels)
  await part(/^Room/); await expect(since).toBeVisible({ timeout: 8_000 })
  await page.getByRole('button', { name: 'With room correction' }).click(); await expect(since).toHaveCount(0); await expect.poll(() => JSON.stringify(e.eq().room.channels) !== old).toBe(true)
  await part(/^Loudspeaker/)

  // Another correction does not leave the filters of the single channels behind.
  await page.getByRole('group', { name: 'Compare by ear' }).getByRole('button', { name: 'Without' }).click(); await expect.poll(() => e.eq().eq.channels).toEqual([])
  expect(errors).toEqual([])
})

test('2.1: one subwoofer has no choice of ways, and everything else is the same', async ({ page }) => {
  const e = await open(page, { L: [1], R: [2], Sub: [4] }, 'loudspeakers')
  await view(page, 'Measure'); await page.getByRole('button', { name: 'New measurement' }).click()
  await page.getByLabel('Measurement microphone').selectOption('umik'); await page.getByLabel('Find the level by itself').uncheck()
  await page.getByRole('button', { name: 'Measure position 1' }).click(); await page.getByRole('button', { name: 'Use this measurement' }).click()
  expect(e.of('/api/measure/start')).toMatchObject([{ channels: [0, 1, 3] }])
  const panel = page.getByRole('region', { name: 'From a measurement' }), row = (n: string) => panel.getByRole('row').filter({ hasText: n }); await expect(row('Subwoofer')).toContainText('Hz')
  await expect(panel.getByText('At the wall behind you')).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Correct with EQ' })).toBeDisabled()
  await panel.getByRole('button', { name: 'Use these settings' }).click(); await expect(panel.getByRole('button', { name: 'These settings are in use' })).toBeVisible()
  const sent = e.of('/api/speakers'); expect(sent).toHaveLength(1); expect(sent[0]).toMatchObject({ crossover: 80, subs: [{ channel: 4, level: 0, phase: false }] }); expect(sent[0].speakers.map((s: any) => [s.role, s.cut])).toEqual([['L', -1], ['R', -1], ['Sub', -1]])

  // Another distance or crossover is heard at once.
  await panel.getByLabel('Distance to the microphone in cm').fill('250'); await panel.getByLabel('Distance to the microphone in cm').press('Enter')
  await expect.poll(() => e.state().speakers[0].distance).toBe(250)
  await panel.getByLabel('Crossover in Hz').fill('100'); await panel.getByLabel('Crossover in Hz').press('Enter'); await expect.poll(() => e.state().crossover).toBe(100)
  await panel.getByRole('button', { name: 'As proposed' }).click(); await expect.poll(() => e.state().crossover).toBe(80)

  await panel.getByRole('button', { name: 'Correct with EQ' }).click(); await expect.poll(() => e.eq().room.channels.length, { timeout: 8_000 }).toBe(4)
  expect(e.eq().room.channels[2]).toEqual([]); expect(e.eq().eq.channels[3]).toEqual([])        // nobody on channel 3, and the subwoofer is left to the room
  await page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name: /^Room/ }).click(); await page.getByRole('tab', { name: 'Measurement' }).click()
  await expect(page.getByRole('img', { name: 'Bass of the subwoofer in the room against frequency' })).toBeVisible(); await expect(page.getByRole('group', { name: 'Left and right' })).toHaveCount(0)
})
