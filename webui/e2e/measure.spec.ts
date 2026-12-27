import { test, expect, type Page } from '@playwright/test'
import { average, combine, deconvolve, design, eqDb, FREQS, loudness, parseCalibration, response, Sweep, sweepAt, targetDb } from '../src/measure'
import { Band, computeCoeffs, magnitudeDb } from '../src/dsp'
import { infoFrom, pack, TUNE, unpack } from '../src/library'
import { Files, infoOf, library } from './library-mock'

// A loudspeaker and a room with known faults, as the microphone would hear them.
const FS = 48000
const FAULTS = [['highpass', 60, 0, 0.7], ['peaking', 900, 6, 1.5], ['peaking', 3000, -5, 2]] as const
const coeffs = FAULTS.map(([t, f, g, q]) => computeCoeffs(t, f, g, q, FS))
const truth = FREQS.map((f) => coeffs.reduce((s, c) => s + magnitudeDb(c, f, FS), 0))
function record(s: Sweep, o: { reflections?: [number, number][]; noise?: number; second?: number; gain?: number; bands?: Partial<Band>[] } = {}) {
  const n = Math.round((s.seconds + 2.2) * FS), level = 10 ** (s.levelDb / 20), x = new Float64Array(n)
  for (let i = 0; i < n; i++) { const v = sweepAt(i / (FS * s.ratio) - 0.6, s); x[i] = level * (v + (o.second ?? 0) * v * v) }
  for (const c of [...coeffs, ...(o.bands ?? []).map((b) => computeCoeffs((['peaking', 'lowshelf', 'highshelf'] as const)[b.type as unknown as number], b.frequency!, b.gainDb!, b.q!, FS))]) {
    let z1 = 0, z2 = 0
    for (let i = 0; i < n; i++) { const v = x[i], y = c.b0 * v + z1; z1 = c.b1 * v - c.a1 * y + z2; z2 = c.b2 * v - c.a2 * y; x[i] = y }
  }
  const out = new Float32Array(n)
  let seed = 1
  for (let i = 0; i < n; i++) {
    let v = x[i - 400] ?? 0
    for (const [d, a] of o.reflections ?? []) v += a * (x[i - 400 - d] ?? 0)
    seed = (seed * 16807) % 2147483647
    out[i] = (o.gain ?? 1) * v + (o.noise ?? 0) * (seed / 1073741823.5 - 1)
  }
  return out
}
const SWEEP: Sweep = { inRate: FS, ratio: 1, f1: 15, f2: 22000, seconds: 3, levelDb: -20 }
const error = (c: number[], from: number, to: number) => Math.max(...FREQS.map((f, i) => (f < from || f > to ? 0 : Math.abs(c[i] - truth[i]))))
const W = { gateMs: 8, cycles: 6 }

test.describe('calculation', () => {
  test('the response comes out right, also with noise, distortion and a microphone that runs too fast', () => {
    expect(error(response(deconvolve(record(SWEEP), SWEEP)[0], W).db, 60, 18000)).toBeLessThan(0.2)
    const s = { ...SWEEP, ratio: 1.0001 }, shot = deconvolve(record(s, { noise: 3e-4, second: 0.05 }), s)[0]
    expect(error(response(shot, W).db, 80, 15000)).toBeLessThan(0.4)
    expect(shot.distortion).toBeGreaterThan(0.015); expect(shot.distortion).toBeLessThan(0.04)     // 2.5 %, shaped by the loudspeaker
    expect(shot.snrDb - deconvolve(record(s, { noise: 3e-3 }), s)[0].snrDb).toBeCloseTo(20, 0)
  })

  test('the window keeps reflections out', () => {
    const shot = deconvolve(record(SWEEP, { reflections: [[620, 0.6], [1100, -1.3]] }), SWEEP)[0]     // one is louder than the direct sound
    expect(error(response(shot, { gateMs: 10, cycles: 3 }).db, 500, 18000)).toBeLessThan(0.2)
    expect(error(response(shot, { gateMs: 100, cycles: 3 }).db, 500, 18000)).toBeGreaterThan(3)
  })

  test('filters: broad errors are corrected, narrow dips and the ends are not', () => {
    const o = { target: { slope: 0, bass: 0 }, maxBoost: 6, bands: 10, rate: FS }, none = FREQS.map(() => 0)
    const at = (c: number[], f: number) => c[FREQS.findIndex((x) => x >= f)]
    const d = design(average([response(deconvolve(record(SWEEP), SWEEP)[0], W)]), o)
    expect(d.before).toBeGreaterThan(1.8); expect(d.after).toBeLessThan(0.7)
    expect(at(d.eq, 900)).toBeLessThan(-4); expect(at(d.eq, 3000)).toBeGreaterThan(3); expect(at(d.eq, 25)).toBeLessThan(1.5)
    expect(d.pre).toBeLessThanOrEqual(-Math.max(...eqDb(d.filters, FS)))
    const bump = (f0: number, g: number, octaves: number) => FREQS.map((f) => g * Math.exp(-0.5 * (Math.log2(f / f0) / octaves) ** 2))
    const of = (db: number[], spread = none) => design({ db, spread, snr: none.map(() => 60) }, o)
    expect(of(bump(1500, -12, 0.06)).filters).toEqual([])
    expect(at(of(bump(1500, 6, 0.4)).eq, 1500)).toBeLessThan(-5)
    expect(at(of(bump(1500, 6, 0.4), none.map(() => 10)).eq, 1500)).toBeGreaterThan(-2)              // the positions disagree
    const small = of(FREQS.map((f) => -10 * Math.log10(1 + (200 / f) ** 8)))                         // a loudspeaker for a laptop
    expect(small.range[0]).toBeGreaterThan(140); expect(at(small.eq, 60)).toBeLessThan(1)
    expect(Math.max(...FREQS.map((f, i) => (f < small.range[0] / 2 ? small.eq[i] : 0)))).toBeLessThan(0.7)
    const ask = (bass: number, maxBoost = 12) => design({ db: truth, spread: none, snr: none.map(() => 60) }, { ...o, maxBoost, target: { slope: -0.9, bass } })
    const level = (d: ReturnType<typeof ask>) => at(d.eq, 80) - loudness(d.eq, truth)
    expect(ask(6).range).toEqual(ask(0).range)                                                       // the range is that of the loudspeaker
    expect(level(ask(3))).toBeGreaterThan(level(ask(0)) + 1); expect(level(ask(6))).toBeGreaterThan(level(ask(3)) + 1)
    expect(ask(3, 6).limited![0]).toBeLessThan(80); expect(ask(0, 12).limited).toBeNull()
    expect(ask(0).range[1]).toBeGreaterThan(18000); expect(design({ db: truth, spread: none, snr: none.map(() => 60) }, { ...o, from: 200, to: 5000 }).range.map((f) => Math.round(f / 100))).toEqual([2, 50])
    const deep = bump(110, -20, 0.12), gap = of(deep)
    expect(gap.range[0]).toBeLessThan(25)                                                            // a dip of the room is not the end
  })

  test('two stages: the room gets the bass, the loudspeaker the rest, together they reach the target', () => {
    const none = FREQS.map(() => 0), snr = FREQS.map(() => 60), at = (c: number[], f: number) => c[FREQS.findIndex((x) => x >= f)]
    const bump = (f0: number, g: number, octaves: number) => FREQS.map((f) => g * Math.exp(-0.5 * (Math.log2(f / f0) / octaves) ** 2)), sum = (...c: number[][]) => none.map((_, i) => c.reduce((t, x) => t + x[i], 0))
    const own = sum(bump(900, 5, 0.4), bump(4000, -4, 0.5)), modes = sum(bump(45, 12, 0.12), bump(120, 7, 0.15))
    // Sound that is reflected makes everything louder, and the modes are not in the direct sound.
    const heard = combine({ db: own, spread: none, snr }, { db: sum(own, modes, none.map(() => 5)), spread: none, snr }, 300)
    expect(Math.max(...sum(own, modes).map((v, i) => Math.abs(v - heard.db[i])))).toBeLessThan(0.5)
    const target = { slope: -0.9, bass: 3 }, o = { rate: FS, split: 300 }
    const room = (db: number[], more = {}) => design({ db, spread: none, snr }, { ...o, stage: 'room', target, maxBoost: 3, bands: 8, ...more })
    const box = (t: typeof target) => design(heard, { ...o, stage: 'speaker', target: t, maxBoost: 6, bands: 10 })
    const r = room(heard.db), flat = box({ slope: 0, bass: 0 }), warm = box(target)
    expect(at(r.eq, 45)).toBeLessThan(-10); expect(at(r.eq, 120)).toBeLessThan(-5); expect(Math.abs(at(r.eq, 900))).toBeLessThan(0.3)
    expect(Math.max(...flat.eq.map((v, i) => (FREQS[i] < 200 ? Math.abs(v) : 0)))).toBeLessThan(1.5); expect(at(flat.eq, 900)).toBeLessThan(-3)
    const left = FREQS.flatMap((f, i) => (f > 35 && f < 16000 ? [heard.db[i] + r.eq[i] + warm.eq[i] - (warm.offset + targetDb(f, target))] : []))
    expect(Math.sqrt(left.reduce((t, v) => t + v * v, 0) / left.length)).toBeLessThan(0.6)
    expect(Math.max(...room(bump(90, -15, 0.1)).eq)).toBeLessThan(1)                                 // a cancellation stays
    const small = FREQS.map((f) => -10 * Math.log10(1 + (170 / f) ** 8)), nothing = room(small, { split: 50 })
    expect(nothing.filters).toEqual([]); expect(nothing.after).toBe(0)                               // the loudspeaker does not play there
  })

  test('calibration files', () => {
    const c = parseCalibration('"Sens Factor =-1.4dB, SERNO: 7000000"\r\n20.0\t-2.0\t0\r\n1000\t0.0\r\n10000 3\n20000,5\n')
    expect(c[0]).toBeCloseTo(-2); expect(c[FREQS.length - 1]).toBeCloseTo(5, 1)
    expect(c[FREQS.findIndex((f) => f >= 1000)]).toBeCloseTo(0, 1)
    for (const bad of ['hello', '20 0\n30 1', '<html>1000 2</html>']) expect(() => parseCalibration(bad)).toThrow()
  })
})

type Call = { path: string; body: any }
// What the room does to the left and the right loudspeaker.
const MODES = [[{ type: 0, frequency: 80, gainDb: 11, q: 6 }, { type: 0, frequency: 140, gainDb: 6, q: 5 }], [{ type: 0, frequency: 80, gainDb: 6, q: 6 }, { type: 0, frequency: 200, gainDb: 9, q: 6 }]] as unknown as Partial<Band>[][]
const NO_ROOM = { global: [], channels: [[], []], trimDb: 0, on: true, label: '' }
async function open(page: Page, calls: Call[], o: { now?: string; gain?: number; failAt?: number; holdAt?: number; room?: boolean; eq?: any; files?: Files; curves?: { curves: any[] }; before?: () => Promise<void> } = {}) {
  const lib = library(o.files ?? new Map(), o.curves)
  let dev = 'mon', now = o.now ?? 'loudspeakers', eq: any = { global: [], channels: [[], []], trimDb: 0, ...o.eq }, room: any = NO_ROOM, id = 0
  let status: any = { state: 'idle', id: 0 }, raw = Buffer.alloc(0), polls = 0, full = 0
  const listening = () => ({ now, headphones: { device: 'mon', deviceName: '', label: '' }, loudspeakers: { device: dev, deviceName: '', label: '' } })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any, code = 200) => route.fulfill({ status: code, json: d })
    const post = route.request().method() === 'POST', body = post && path !== '/api/measurements/file' ? route.request().postDataJSON() : null
    if (await lib(route, body)) return
    if (post) {
      calls.push({ path, body })
      if (path === '/api/eq') { eq = body; room = body.room ?? room }
      if (path === '/api/eq/room') room = body
      if (path === '/api/eq/room/bypass') { room = { ...room, on: !body.on }; return json({ bypass: body.on }) }
      if (path === '/api/listening') { now = body.mode; if (body.device) { dev = body.device; eq = { global: [], channels: [[], []], trimDb: 0, label: 'Bookshelf' }; room = NO_ROOM } return json({ device: dev, preset: eq.label ?? '', listening: listening(), eq: { ...eq, room, numChannels: 2 } }) }
      if (path === '/api/measure/cancel') { status = { ...status, state: 'failed', error: 'Cancelled' }; return json(status) }
      if (path === '/api/measure/start') {
        if (++id === o.failAt) { id--; o.failAt = 0; return json({ error: 'This microphone is not connected.' }, 409) }
        const place = body.throughEq || body.seconds < 5 ? 0 : full++                // the room sounds different at each position
        const s: Sweep = { ...SWEEP, seconds: Math.min(1.5, body.seconds), levelDb: body.levelDb }
        const one = (ch: number) => record(s, { reflections: [[300 + 40 * place, 0.3]], noise: 2e-4, gain: (o.gain ?? 0.5) * (ch ? 1.3 : 1), bands: [...(o.room ? MODES[ch] : []), ...(body.throughEq ? [...eq.global, ...room.global, ...(room.channels[ch] ?? [])] : [])] })
        const a = one(body.channel), at = body.then === undefined ? 0 : Math.round((s.seconds + 0.3) * FS), x = new Float32Array(a.length + at)
        x.set(a); if (at) { one(body.then).forEach((v, i) => { x[at + i] += v }); s.thenAt = at / FS }
        raw = Buffer.from(x.map((v) => Math.max(-1, Math.min(1, v))).buffer); polls = 0
        status = { ...s, state: 'running', id, progress: 0, error: '' }
        return json(status)
      }
      return json({})
    }
    if (path === '/api/measure') { if (status.state === 'running') { status.progress = 0.5; if (++polls > 2 && id !== o.holdAt) status = { ...status, state: 'done', progress: 1 } } return json(status) }
    if (path === '/api/measure/recording') return route.fulfill({ body: raw, contentType: 'application/octet-stream' })
    if (path === '/api/eq') return json({ ...eq, room, numChannels: 2, preset: eq.label ?? '' })
    if (path === '/api/output-profile') return json({ device: dev, preset: eq.label ?? '', listening: listening() })
    if (path === '/api/output-devices') return json({ current: dev, devices: [{ uid: 'mon', name: 'Desk speakers', channels: 2 }, { uid: 'big', name: 'Living room', channels: 2 }] })
    if (path === '/api/input-devices') return json({ current: '', active: false, devices: [{ uid: 'umik', name: 'UMIK-1', inputChannels: 1 }, { uid: 'int', name: 'MacBook Air Microphone', inputChannels: 1 }] })
    if (path === '/api/audio-settings') return json({ sampleRate: 48000, bufferSize: 512, sampleRates: [48000], bufferSizes: [512] })
    return json({})
  })
  if (o.before) await o.before()
  await page.goto('/')
  await page.waitForLoadState('networkidle')
}
const view = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true }).click()
const measured = async (page: Page) => { await view(page, 'EQ'); await page.getByRole('tab', { name: 'Measurement' }).click() }
const undo = (page: Page) => page.getByRole('button', { name: 'Undo' }).click()
// Without any measurement it starts with a new one.
const start = async (page: Page) => { await view(page, 'Measure'); await page.getByRole('button', { name: 'New measurement' }).click(); await expect(page.getByLabel('Name of the measurement')).toHaveValue('Desk speakers') }
const card = (page: Page, name: string) => page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name: new RegExp(`^${name}`) })
const stored = (page: Page, stage: string, name: string) => page.getByRole('list', { name: `Measurements for the ${stage}` }).getByRole('button', { name, exact: true })
const use = (page: Page) => page.getByRole('button', { name: 'Use this measurement' }).click()
const curve = (page: Page, name: string) => page.getByRole('group', { name: 'Compare by ear' }).getByRole('button', { name, exact: true })
const eqs = (calls: Call[]) => calls.filter((c) => c.path === '/api/eq').map((c) => c.body)
async function measureOne(page: Page) {
  await page.getByLabel('Measurement microphone').selectOption('umik')
  await page.getByLabel('Find the level by itself').uncheck()
  await page.getByRole('button', { name: 'Measure position 1' }).click()
  await expect(spot(page, 1)).toHaveAccessibleName('Position 1, measured', { timeout: 20_000 })
}
const spot = (page: Page, n: number) => page.getByRole('group', { name: 'Positions' }).getByRole('button', { name: new RegExp(`^Position ${n}\\b`) })
const starts = (calls: Call[]) => calls.filter((c) => c.path === '/api/measure/start').map((c) => c.body)

test('from the microphone to the correction, checked and still there later', async ({ page }) => {
  test.setTimeout(60_000)
  const calls: Call[] = [], files: Files = new Map()
  await open(page, calls, { files }); await start(page)
  await expect(page.getByRole('button', { name: 'Measure position 1' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Use this measurement' })).toHaveCount(0)
  await page.getByLabel('Measurement microphone').selectOption('int')
  await expect(page.getByText('A built-in microphone is too close to the loudspeakers')).toBeVisible()
  await page.getByLabel('Measurement microphone').selectOption('umik')
  await page.getByRole('group', { name: 'Where you listen' }).getByRole('button', { name: 'Quick' }).click()
  await expect(page.getByRole('group', { name: 'Positions' }).getByRole('button')).toHaveCount(3)
  await expect(page.getByText('Where your head usually is, at ear height')).toBeVisible()

  await page.getByRole('button', { name: 'Measure position 1' }).click()
  await expect(spot(page, 1)).toHaveAccessibleName('Position 1, measured', { timeout: 20_000 })
  const first = starts(calls), quiet = first.filter((b) => b.seconds < 5)
  expect(quiet[0].levelDb).toBe(-45)                                                                // starts quietly, then goes up
  expect(quiet.every((b, i) => !i || b.levelDb > quiet[i - 1].levelDb && b.levelDb <= -12)).toBe(true)
  expect(first.at(-1)).toMatchObject({ channel: 0, then: 1, mic: 'umik', throughEq: false })      // both in one recording
  await expect(page.getByText('Position 2 of 3: move the microphone 15 cm to the left')).toBeVisible()
  for (const n of [2, 3]) {
    await page.getByRole('button', { name: `Measure position ${n}` }).click()
    await expect(spot(page, n)).toHaveAccessibleName(`Position ${n}, measured`, { timeout: 20_000 })
    if (n === 2) await expect(page.getByText('Position 3 of 3: move the microphone 30 cm to the right')).toBeVisible()
  }
  await expect(page.getByText('All positions are measured')).toBeVisible()
  expect(eqs(calls)).toEqual([])
  expect([...files.keys()]).toEqual(['Desk speakers'])
  expect(infoOf(files.get('Desk speakers')!)).toMatchObject({ output: 'mon', mic: 'UMIK-1', cols: 3, rows: 1, places: ['0,0', '-15,0', '15,0'] })

  await use(page)                                                                                   // both stages at once
  await expect(card(page, 'Loudspeaker')).toContainText('Desk speakers, Neutral')
  await expect(card(page, 'Room')).toContainText('Desk speakers, room')
  await expect(page.getByText('right loudspeaker arrives 2.3 dB louder')).toBeVisible()
  await expect.poll(() => eqs(calls).length).toBe(1)
  const sent = eqs(calls)[0]
  expect(sent.label).toBe('Desk speakers, Neutral · measured (3 positions)')
  expect(sent.global.some((b: any) => b.type === 0 && Math.abs(b.frequency - 900) < 60 && b.gainDb < -3)).toBe(true)
  expect(sent.global.some((b: any) => b.type === 0 && Math.abs(b.frequency - 3000) < 300 && b.gainDb > 2)).toBe(true)
  expect(sent.trimDb).toBeLessThan(0)
  await page.setViewportSize({ width: 420, height: 900 })                                            // also fits a small window
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.getByRole('button', { name: 'Check at position 1' }).click()
  await expect(page.getByText(/the filters do what was calculated, to within 0\.\d dB/)).toBeVisible({ timeout: 20_000 })
  expect(starts(calls).at(-1)).toMatchObject({ channel: 0, then: 1, throughEq: true })

  await page.reload(); await measured(page)
  await expect(curve(page, 'Neutral')).toHaveAttribute('aria-pressed', 'true')                      // it knows what plays
  await expect(page.getByRole('switch', { name: 'Room on' })).toBeChecked()
  await view(page, 'Measure')
  const row = page.getByRole('group', { name: 'Desk speakers' })
  await expect(row).toContainText('3 positions'); await expect(row).toContainText('In use: loudspeaker and room')
  await row.getByRole('button', { name: 'Open' }).click()
  await expect(spot(page, 3)).toHaveAccessibleName('Position 3, measured')
  await page.getByRole('button', { name: 'All measurements' }).click()
  const played = eqs(calls).length
  await row.getByRole('button', { name: 'Delete Desk speakers' }).click()
  await row.getByRole('button', { name: /^Delete Desk speakers/ }).click()
  await expect.poll(() => files.size).toBe(0)
  await measured(page)                                                                      // what plays stays
  await expect(card(page, 'Loudspeaker')).toContainText('Desk speakers, Neutral')
  expect(eqs(calls)).toHaveLength(played)
})

test('goes on by itself, and Stop stops', async ({ page }) => {
  test.setTimeout(60_000)
  const calls: Call[] = []
  await open(page, calls, { holdAt: 2 }); await start(page)                                          // the second one lasts until it is stopped
  await page.getByLabel('Measurement microphone').selectOption('umik')
  await page.getByLabel('Find the level by itself').uncheck()
  await page.getByLabel('Go on by itself').check()
  await page.getByRole('button', { name: 'Measure position 1' }).click()
  await expect(page.getByText(/Move the microphone 15 cm to the left and 15 cm towards the loudspeakers\. Position 2 starts in \d s/)).toBeVisible({ timeout: 20_000 })
  expect(starts(calls)).toHaveLength(1)
  await expect.poll(() => starts(calls).length, { timeout: 15_000 }).toBeGreaterThan(1)
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect.poll(() => calls.filter((c) => c.path === '/api/measure/cancel').length).toBeGreaterThan(0)
  await expect(page.getByRole('button', { name: 'Measure position 2' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('nothing plays into headphones, and problems are said plainly', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls, { now: 'headphones', gain: 40, failAt: 1 })
  await expect(page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Measure' })).toHaveCount(0)
  await page.getByRole('group', { name: 'Listen with' }).getByRole('button', { name: '2.0 / 2.1' }).click(); await start(page)
  await page.getByLabel('Measurement microphone').selectOption('umik')
  await page.getByLabel('Find the level by itself').uncheck()
  await page.getByRole('button', { name: 'Measure position 1' }).click()
  await expect(page.getByRole('alert')).toContainText('This microphone is not connected.')
  await page.getByRole('button', { name: 'Measure position 1' }).click()
  await expect(page.getByRole('alert')).toContainText('The microphone was overloaded', { timeout: 20_000 })
  await expect(spot(page, 1)).toHaveAccessibleName('Position 1')
  await page.getByLabel('Calibration file').setInputFiles({ name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('nothing') })
  await expect(page.getByRole('alert')).toContainText('This is not a calibration file')
  await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'EQ', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Add band' })).toBeVisible()
})

test('another output has its own corrections, and a file that cannot be read stops nothing', async ({ page }) => {
  const calls: Call[] = [], files: Files = new Map([['Desk speakers', fileOf(['0,0'])], ['Torn', fileOf(['0,0']).subarray(0, -8)]])
  await open(page, calls, { files }); await measured(page)
  await card(page, 'Room').click(); await stored(page, 'room', 'Desk speakers').click()
  await expect.poll(() => rooms(calls).length).toBe(1)
  await card(page, 'Output').click()
  await page.getByRole('combobox', { name: 'Output of your stereo loudspeakers' }).selectOption('big')
  await expect(card(page, 'Loudspeaker')).toContainText('Bookshelf')
  await expect(card(page, 'Room')).toContainText('No correction')
  await card(page, 'Room').click(); await stored(page, 'room', 'Desk speakers').click()
  await expect.poll(() => rooms(calls).length).toBe(2)
  await undo(page)                                                                                   // to what this output had, not the other one
  await expect.poll(() => rooms(calls).at(-1)).toMatchObject({ label: '', global: [] }); await expect(card(page, 'Loudspeaker')).toContainText('Bookshelf')
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled()

  await stored(page, 'room', 'Desk speakers').click(); await expect(card(page, 'Room')).toContainText('Desk speakers, room')
  await stored(page, 'room', 'Torn').click()
  await expect(page.getByRole('alert')).toContainText('it is damaged')
  await card(page, 'Loudspeaker').click()
  await page.getByRole('tab', { name: 'Measurement' }).click()
  await stored(page, 'loudspeaker', 'Desk speakers').click()
  await expect.poll(() => eqs(calls).at(-1)?.label).toBe('Desk speakers, Neutral · measured (1 position)')
  await expect(page.getByText('Loading the measurement')).toHaveCount(0)
  await expect(card(page, 'Room')).toContainText('Desk speakers, room')                               // what was in use stays
})

test('Use at a measurement sets both stages', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls, { files: new Map([['Desk speakers', fileOf(['0,0'])]]) }); await view(page, 'Measure')
  await page.getByRole('group', { name: 'Desk speakers' }).getByRole('button', { name: 'Use' }).click()
  await expect(card(page, 'Room')).toContainText('Desk speakers, room')
  await expect.poll(() => calls.filter((c) => ['/api/eq', '/api/eq/room', '/api/listening'].includes(c.path)).map((c) => c.path)).toEqual(['/api/eq'])
  expect(eqs(calls)[0]).toMatchObject({ label: 'Desk speakers, Neutral · measured (1 position)', room: { label: 'Desk speakers, room · measured (1 position)' } })
  await undo(page)                                                                                   // what the loudspeakers had, in both
  await expect.poll(() => eqs(calls).at(-1)).toMatchObject({ global: [], label: '', room: { global: [], label: '' } })
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled()
})

test('target curves are compared by ear, changed afterwards, and what was there comes back', async ({ page }) => {
  test.setTimeout(60_000)
  const calls: Call[] = []
  await open(page, calls)
  await page.getByRole('button', { name: 'Add band' }).click()                                       // an EQ of their own, before
  await expect.poll(() => eqs(calls).length).toBe(1)
  const own = eqs(calls)[0]
  await start(page); await measureOne(page); await measured(page)
  await expect(curve(page, 'Neutral')).toHaveCount(0)                                                // nothing chosen, nothing changed
  await stored(page, 'loudspeaker', 'Desk speakers').click()
  await expect.poll(() => eqs(calls).length).toBe(2)
  await expect(curve(page, 'Neutral')).toHaveAttribute('aria-pressed', 'true')
  await expect(card(page, 'Room')).toContainText('No correction')

  // Each click plays at once, all equally loud, none can clip.
  const played: any[] = []
  for (const name of ['Flat', 'Warm', 'Neutral', 'Without']) {
    const n = eqs(calls).length
    await curve(page, name).click()
    await expect(curve(page, name)).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => eqs(calls).length).toBe(n + 1)
    played.push(eqs(calls)[n])
  }
  expect(played.map((b) => b.label)).toEqual([...['Flat', 'Warm', 'Neutral'].map((n) => `Desk speakers, ${n} · measured (1 position)`), 'No correction'])
  expect(played[3].global).toEqual([])
  const loud = played.map((b) => { const eq = eqDb(b.global.map((x: any) => [x.type, x.frequency, x.gainDb, x.q]), FS); return { total: b.trimDb + loudness(eq, truth), top: b.trimDb + Math.max(...eq) } })
  for (const l of loud) { expect(Math.abs(l.total - loud[3].total)).toBeLessThan(0.3); expect(l.top).toBeLessThan(0.05) }

  // The keys do the same.
  await page.keyboard.press('1')
  await expect(curve(page, 'Flat')).toHaveAttribute('aria-pressed', 'true')
  // A change makes a copy that plays, and Flat is still there to compare with.
  await page.getByLabel('Bass in dB').fill('4')
  await expect(curve(page, 'Flat 2')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => eqs(calls).at(-1).label).toBe('Desk speakers, Flat 2 · measured (1 position)')
  const bass = (b: any) => eqDb(b.global.map((x: any) => [x.type, x.frequency, x.gainDb, x.q]), FS)[FREQS.findIndex((f) => f >= 150)] + b.trimDb
  const warmer = bass(eqs(calls).at(-1))
  await curve(page, 'Flat').click()
  await expect.poll(() => eqs(calls).at(-1).label).toBe('Desk speakers, Flat · measured (1 position)')
  expect(warmer).toBeGreaterThan(bass(eqs(calls).at(-1)) + 0.5)
  await curve(page, 'Flat 2').click()
  await page.getByLabel('Name of the curve').fill('Evening')
  await expect.poll(() => eqs(calls).at(-1).label).toBe('Desk speakers, Evening · measured (1 position)')
  // Limits and the window are heard while changing them.
  await page.getByText('Limits', { exact: true }).locator('..').getByText('Change').click()
  await page.getByLabel('Correct up to, in Hz').fill('2000')
  await expect.poll(() => Math.max(...eqs(calls).at(-1).global.map((b: any) => b.frequency))).toBeLessThanOrEqual(2000)
  await page.getByLabel('Correct up to, in Hz').fill('20000')
  await page.waitForTimeout(3500)                                                                    // the engine is asked for its state meanwhile
  await expect(curve(page, 'Evening')).toHaveAttribute('aria-pressed', 'true')

  await undo(page)                                                                                    // comparing was one step
  await expect.poll(() => eqs(calls).at(-1).global).toEqual(own.global)
  expect(eqs(calls).at(-1).trimDb).toBe(0)
  await expect(card(page, 'Loudspeaker')).toContainText('Filters set by hand')
  await expect(page.getByRole('group', { name: 'Compare by ear' })).toHaveCount(0)

  // Leaving while comparing without: the correction is there, switched off, and nothing is turned down.
  await stored(page, 'loudspeaker', 'Desk speakers').click(); await curve(page, 'Without').click()
  await expect.poll(() => eqs(calls).at(-1).label).toBe('No correction')
  expect(eqs(calls).at(-1).trimDb).toBeLessThan(-1)
  await expect(card(page, 'Loudspeaker')).toContainText('Playing without, to compare')
  await page.getByRole('tab', { name: 'Edit by hand' }).click()
  await expect.poll(() => eqs(calls).at(-1)).toMatchObject({ on: false, label: 'Desk speakers, Evening · measured (1 position)' })
  expect(eqs(calls).at(-1).global.length).toBeGreaterThan(0)
  await expect(page.getByRole('switch', { name: 'Loudspeaker on' })).not.toBeChecked()
  await page.getByRole('switch', { name: 'Loudspeaker on' }).check()
  await expect.poll(() => calls.filter((c) => c.path === '/api/eq/bypass').at(-1)?.body).toEqual({ on: false })

  // Curves are kept, and can be deleted.
  await page.reload(); await measured(page)
  await stored(page, 'loudspeaker', 'Desk speakers').click(); await curve(page, 'Evening').click()
  await page.getByRole('button', { name: 'Delete Evening' }).click()
  await page.getByRole('button', { name: /^Delete Evening/ }).click()
  await expect(curve(page, 'Evening')).toHaveCount(0)
  await expect(curve(page, 'Neutral')).toHaveAttribute('aria-pressed', 'true')
})

// One position, both loudspeakers, as a stored measurement.
const shotsOf = (places: string[], o: Parameters<typeof record>[1] = {}) => Object.fromEntries(places.flatMap((p, i) => [0, 1].map((ch) => [`${p}:${ch}`, deconvolve(record(SWEEP, { ...o, reflections: [[300 + 40 * i, 0.3]], bands: MODES[ch] }), SWEEP)[0]])))
const fileOf = (places: string[], info: any = {}, o: Parameters<typeof record>[1] = {}) => Buffer.from(pack(infoFrom({ date: '2026-12-01T10:00:00Z', loudspeaker: 'Desk speakers', output: 'mon', places, ...info }), shotsOf(places, o)))

test('switching to the headphones while comparing without leaves the loudspeakers their correction, switched off', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls, { files: new Map([['Desk speakers', fileOf(['0,0'])]]) }); await measured(page)
  await stored(page, 'loudspeaker', 'Desk speakers').click(); await curve(page, 'Without').click()
  await expect.poll(() => eqs(calls).at(-1)?.label).toBe('No correction')
  await page.getByRole('group', { name: 'Listen with' }).getByRole('button', { name: 'Headphones' }).click()
  await expect.poll(() => calls.filter((c) => ['/api/eq', '/api/listening'].includes(c.path)).slice(-2).map((c) => c.path)).toEqual(['/api/eq', '/api/listening'])
  expect(eqs(calls).at(-1)).toMatchObject({ on: false, label: 'Desk speakers, Neutral · measured (1 position)' })
  expect(eqs(calls).at(-1).global.length).toBeGreaterThan(0)
})

test('positions can be left out, also later', async ({ page }) => {
  const calls: Call[] = [], files: Files = new Map([['Desk speakers', fileOf(['0,0', '-15,0'])]])
  await open(page, calls, { files }); await measured(page)
  await stored(page, 'loudspeaker', 'Desk speakers').click()
  await expect.poll(() => eqs(calls).at(-1)?.label).toBe('Desk speakers, Neutral · measured (2 positions)')
  const used = page.getByRole('group', { name: 'Positions used' }), change = () => page.locator('summary[aria-label^=Positions]').click()
  await expect(page.locator('summary[aria-label^=Positions]')).toContainText('All 2 are used'); await change()
  await expect(used.getByRole('button')).toHaveText(['Position 1', '-15 / 0 cm'])
  await used.getByRole('button', { name: '-15 / 0 cm' }).click()
  await expect.poll(() => eqs(calls).at(-1).label).toBe('Desk speakers, Neutral · measured (1 position)')
  await expect(used.getByRole('button', { name: 'Position 1' })).toBeDisabled()                      // one is needed
  await expect.poll(() => infoOf(files.get('Desk speakers')!).without).toEqual(['-15,0'])
  await page.reload(); await measured(page); await expect(page.locator('summary[aria-label^=Positions]')).toContainText('1 of 2 are used'); await change()
  await expect(used.getByRole('button', { name: '-15 / 0 cm' })).toHaveAttribute('aria-pressed', 'false')
  await expect(curve(page, 'Neutral')).toHaveAttribute('aria-pressed', 'true')
})

test('a measurement file: what goes in comes out, anything else is refused', () => {
  const shots = shotsOf(['0,0']), info = infoFrom({ date: 'd', output: 'o', places: ['0,0'], cal: { name: 'c', db: [1, 2] }, tune: { split: 250, curve: 7, bands: null } })
  expect(info.tune).toEqual({ ...TUNE, split: 250 }); expect(info.cal).toEqual({ name: 'c', db: [1, 2] })
  const file = pack(info, shots), back = unpack(file.buffer)
  expect(back.info).toEqual(info); expect(Object.keys(back.shots)).toEqual(['0,0:0', '0,0:1'])
  expect(back.shots['0,0:1'].ir).toEqual(shots['0,0:1'].ir); expect(back.shots['0,0:1']).toMatchObject({ rate: FS, direct: shots['0,0:1'].direct, snrDb: shots['0,0:1'].snrDb })
  for (const bad of [new ArrayBuffer(0), new TextEncoder().encode('RIFF\n{}\n').buffer, file.slice(0, file.length - 8).buffer, new TextEncoder().encode('VSCM1\n{"shots":[{"key":"<b>","ir":0,"noise":0,"rate":48000}]}\n').buffer]) expect(() => unpack(bad as ArrayBuffer)).toThrow('not a VSC measurement')
})

test('each stage can use a measurement of its own; they are renamed, imported and exchanged', async ({ page }) => {
  test.setTimeout(60_000)
  const calls: Call[] = [], files: Files = new Map([['Close', fileOf(['0,0'])], ['Seat', fileOf(['0,0', '-15,0'], { tune: { ...TUNE, split: 250 } })]])
  await open(page, calls, { files }); await measured(page)
  await stored(page, 'loudspeaker', 'Close').click()
  await expect.poll(() => eqs(calls).at(-1)?.label).toBe('Close, Neutral · measured (1 position)')
  await card(page, 'Room').click(); await stored(page, 'room', 'Seat').click()
  await expect(card(page, 'Room')).toContainText('Seat, room')
  await expect(card(page, 'Loudspeaker')).toContainText('Close, Neutral')
  await expect(page.getByText('The loudspeaker uses another measurement: Close.')).toBeVisible()
  // Where they meet is the same for both.
  await expect(page.getByLabel('The room decides below, in Hz')).toHaveValue('250')
  await page.getByLabel('The room decides below, in Hz').fill('200')
  await expect.poll(() => [...files.values()].map((f) => infoOf(f).tune.split)).toEqual([200, 200])
  await page.reload(); await measured(page)
  await expect(curve(page, 'Neutral')).toHaveAttribute('aria-pressed', 'true'); await card(page, 'Room').click(); await expect(roomButton(page, 'With room correction')).toHaveAttribute('aria-pressed', 'true')

  // Renaming goes along with what plays.
  await view(page, 'Measure')
  await page.getByRole('group', { name: 'Close' }).getByRole('button', { name: 'Open' }).click()
  const name = page.getByLabel('Name of the measurement')
  await name.fill('Seat'); await name.press('Enter')
  await expect(page.getByRole('alert')).toContainText('There is a measurement with this name already.')
  await name.fill('Nearfield'); await name.press('Enter')
  await expect.poll(() => eqs(calls).at(-1).label).toBe('Nearfield, Neutral · measured (1 position)')
  await page.getByRole('button', { name: 'All measurements' }).click()

  const input = page.getByLabel('Measurement file')
  await input.setInputFiles({ name: 'x.vscm', mimeType: '', buffer: Buffer.from('nothing') })
  await expect(page.getByRole('alert')).toContainText('This is not a VSC measurement')
  await input.setInputFiles({ name: 'Seat.vscm', mimeType: '', buffer: fileOf(['0,0'], { output: 'else', loudspeaker: 'Other monitors' }) })
  await expect(page.getByRole('group', { name: 'Seat 2' })).toContainText('Other monitors, 1 position')
  expect([...files.keys()].sort()).toEqual(['Nearfield', 'Seat', 'Seat 2'])
  await page.getByRole('group', { name: 'Seat 2' }).getByRole('button', { name: 'Open' }).click()
  await expect(page.getByText('This was measured with Other monitors.')).toBeVisible()               // no more positions of something else
})

test('what an earlier version kept is taken over once, and still plays', async ({ page }) => {
  test.setTimeout(60_000)
  const calls: Call[] = [], files: Files = new Map(), curves = { curves: [] as any[] }, label = 'Desk speakers, Own · measured (1 position)'
  const b64 = (x: Float32Array) => Buffer.from(x.buffer, x.byteOffset, x.byteLength).toString('base64')
  const old = Object.fromEntries(Object.entries(shotsOf(['0,0'])).map(([k, s]) => [k, { ...s, ir: b64(s.ir), noise: b64(s.noise) }]))
  await open(page, calls, { files, curves, eq: { label, global: [{ enabled: true, type: 0, frequency: 900, gainDb: -4, q: 1 }] }, before: async () => {
    await page.route('**/blank', (r) => r.fulfill({ body: '<p>', contentType: 'text/html' })); await page.goto('/blank')
    await page.evaluate(async (old) => {
      const raw = (t: string) => new Float32Array(Uint8Array.from(atob(t), (c) => c.charCodeAt(0)).buffer)
      const shots = Object.fromEntries(Object.entries(old as any).map(([k, s]: any) => [k, { ...s, ir: raw(s.ir), noise: raw(s.noise) }]))
      localStorage.setItem('vsc.measure', JSON.stringify({ cols: 3, rows: 1, step: 15, level: -20, target: { slope: -0.7, bass: 2 }, cal: { name: 'umik.txt', db: Array(481).fill(0) } }))
      await new Promise<void>((ok) => { const o = indexedDB.open('vsc-measure', 1); o.onupgradeneeded = () => o.result.createObjectStore('shots'); o.onsuccess = () => { const t = o.result.transaction('shots', 'readwrite'); t.objectStore('shots').put(shots, 'mon'); t.oncomplete = () => { o.result.close(); ok() } } })
    }, old)
  } })
  await expect.poll(() => [...files.keys()]).toEqual(['Desk speakers'])
  expect(infoOf(files.get('Desk speakers')!)).toMatchObject({ output: 'mon', places: ['0,0'], cal: { name: 'umik.txt' }, tune: { curve: 'own1', gateMs: 8 } })
  await expect.poll(() => curves.curves).toMatchObject([{ id: 'own1', name: 'Own', target: { slope: -0.7, bass: 2 } }])
  await measured(page)
  await expect(curve(page, 'Own')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByLabel('Slope in dB per octave')).toHaveValue('-0.7')
  expect(eqs(calls)).toEqual([])                                                                    // looking changes nothing
  files.clear(); await page.reload(); await measured(page)
  await expect(page.getByText('Its filters stay in use')).toBeVisible(); expect(files.size).toBe(0)  // only once
})

const roomButton = (page: Page, name: string) => page.getByRole('group', { name: 'Room correction' }).getByRole('button', { name, exact: true })
const rooms = (calls: Call[]) => calls.filter((c) => c.path === '/api/eq/room').map((c) => c.body)
const sumDb = (b: any[] = []) => eqDb(b.map((x: any) => [x.type, x.frequency, x.gainDb, x.q]) as any, FS)

test('loudspeaker and room are two stages, compared equally loud', async ({ page }) => {
  test.setTimeout(60_000)
  const calls: Call[] = []
  await open(page, calls, { room: true })
  await start(page); await measureOne(page); await use(page)
  await expect.poll(() => eqs(calls).length).toBe(1)
  const room = eqs(calls)[0].room                                                                    // both at once, nothing in between is heard
  await curve(page, 'Warm').click()
  await expect.poll(() => eqs(calls).length).toBe(2)
  const warm = eqs(calls)[1]
  expect(warm.room).toBeUndefined()
  const db = (b: any, f: number) => sumDb(b)[FREQS.findIndex((x) => x >= f)]
  expect(room).toMatchObject({ on: true, label: 'Desk speakers, room · measured (1 position)', global: [] })
  // What arrives at the microphone, with the reflection after 6.25 ms.
  const heard = [0, 1].map((ch) => truth.map((v, i) => v + sumDb(MODES[ch] as any)[i] + 10 * Math.log10(1.09 + 0.6 * Math.cos(2 * Math.PI * FREQS[i] * 0.00625))))
  const top = (c: number[]) => Math.max(...c.filter((_, i) => FREQS[i] > 40 && FREQS[i] < 250)), level = 1.2            // the 40th percentile above the split
  for (const ch of [0, 1]) {
    const eq = sumDb(room.channels[ch])
    expect(top(heard[ch])).toBeGreaterThan(level + 5); expect(top(heard[ch].map((v, i) => v + eq[i]))).toBeLessThan(level + 2)
    expect(Math.abs(db(room.channels[ch], 900))).toBeLessThan(0.3)
  }
  expect(room.channels[0]).not.toEqual(room.channels[1])
  expect(db(warm.global, 80)).toBeGreaterThan(1)                                                     // the target's bass, no trace of the mode

  await card(page, 'Room').click(); await roomButton(page, 'Without').click()
  await expect.poll(() => rooms(calls).length).toBe(1)
  await expect(roomButton(page, 'Without')).toHaveAttribute('aria-pressed', 'true')
  const off = rooms(calls)[0]
  expect(eqs(calls)).toHaveLength(2); expect(off).toMatchObject({ global: [], channels: [], on: true })
  const loud = (eq: any, r: any) => 10 * Math.log10([0, 1].reduce((t, ch) => {
    const change = sumDb(eq.global).map((v, i) => v + sumDb(r.channels[ch])[i])
    return t + 10 ** (loudness(change, heard[ch]) / 10) * (ch ? 1.69 : 1)
  }, 0)) + eq.trimDb + r.trimDb
  expect(Math.abs(loud(warm, room) - loud(warm, off))).toBeLessThan(0.3)
  for (const r of [room, off]) for (const c of [r.channels[0] ?? [], r.channels[1] ?? []]) expect(r.trimDb + Math.max(...sumDb(c))).toBeLessThan(0.05)

  await page.keyboard.press('r')
  await expect(roomButton(page, 'With room correction')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => rooms(calls).at(-1)).toEqual(room)
  const n = rooms(calls).length
  await page.keyboard.press('1')
  await expect.poll(() => eqs(calls).length).toBe(3)
  expect(eqs(calls)[2].room).toBeUndefined(); expect(rooms(calls)).toHaveLength(n)                   // another curve leaves the room alone
  expect(Math.abs(loud(eqs(calls)[2], room) - loud(warm, room))).toBeLessThan(0.3)
  await card(page, 'Loudspeaker').click()
  await page.getByRole('button', { name: 'Check at position 1' }).click()
  await expect(page.getByText(/the filters do what was calculated, to within 0\.\d dB/)).toBeVisible({ timeout: 20_000 })
  await card(page, 'Room').click()
  await expect(page.getByText(/Strongest resonance: \d+\.\d dB at \d+ Hz/)).toHaveCount(2)

  // Both the same, or nothing for the room at all.
  await page.getByRole('button', { name: 'Both the same' }).click()
  await expect.poll(() => rooms(calls).at(-1).channels).toEqual([])
  expect(db(rooms(calls).at(-1).global, 80)).toBeLessThan(-3)
  await page.getByLabel('The room decides below, in Hz').fill('20')
  await expect(page.getByText('Nothing is left to the room')).toBeVisible()
  // Now the first stage evens out the bass as well. Which filters do it is up to the fit.
  const ripple = (eq: any[]) => { const x = FREQS.flatMap((f, i) => (f > 60 && f < 220 ? [10 * Math.log10((10 ** (heard[0][i] / 10) + 1.69 * 10 ** (heard[1][i] / 10)) / 2) + sumDb(eq)[i]] : [])), m = x.reduce((t, v) => t + v, 0) / x.length; return Math.sqrt(x.reduce((t, v) => t + (v - m) ** 2, 0) / x.length) }
  await expect.poll(() => ripple(eqs(calls).at(-1).global)).toBeLessThan(0.75 * ripple([]))
  expect(calls.flatMap((c) => (c.path === '/api/eq/room' ? [c.body] : c.path === '/api/eq' && c.body.room ? [c.body.room] : [])).at(-1)).toMatchObject({ global: [], channels: [] })

  await undo(page)
  await expect.poll(() => eqs(calls).at(-1)).toMatchObject({ global: [], label: '', trimDb: 0, room: { global: [], label: '', trimDb: 0 } })
})

test('room filters set by hand stay until the room is chosen again', async ({ page }) => {
  test.setTimeout(60_000)
  const calls: Call[] = [], files: Files = new Map([['Desk speakers', fileOf(['0,0'])]])
  await open(page, calls, { files }); await measured(page)
  await stored(page, 'loudspeaker', 'Desk speakers').click(); await expect(curve(page, 'Neutral')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('r')                                                                     // without a choice of its own: the same one
  await expect(card(page, 'Room')).toContainText('Desk speakers, room')
  await page.getByRole('tab', { name: 'Edit by hand' }).click()
  await expect(page.locator('path.other')).toHaveCount(2)                                            // left and right differ
  await card(page, 'Room').click(); await page.getByRole('tab', { name: 'Edit by hand' }).click()
  const edits = rooms(calls).length
  await page.getByRole('button', { name: 'Add band' }).click()
  await expect.poll(() => rooms(calls).length).toBe(edits + 1)
  expect(rooms(calls).at(-1)).toMatchObject({ on: true, label: 'Desk speakers, room · measured (1 position) · changed' })
  expect(rooms(calls).at(-1).channels[0].length).toBeGreaterThan(1); expect(rooms(calls).at(-1).channels[1].length).toBeGreaterThan(0)
  await expect(card(page, 'Room')).toContainText('Desk speakers, roomchanged')

  await page.getByRole('tab', { name: 'Measurement' }).click()
  await expect(page.getByText('You changed the filters by hand since.')).toBeVisible()
  await expect(page.getByRole('list', { name: 'Measurements for the room' })).toContainText('In use, changed')
  await card(page, 'Loudspeaker').click(); await page.getByRole('tab', { name: 'Measurement' }).click(); await curve(page, 'Warm').click()
  await expect.poll(() => eqs(calls).at(-1).label).toBe('Desk speakers, Warm · measured (1 position)')
  expect(eqs(calls).at(-1).room).toBeUndefined(); expect(rooms(calls)).toHaveLength(edits + 1)
  // Switched off at its card, the room comes back with its button.
  await page.getByRole('switch', { name: 'Room on' }).uncheck()
  await card(page, 'Room').click()
  await expect(roomButton(page, 'Without')).toHaveAttribute('aria-pressed', 'true')
  await roomButton(page, 'With room correction').click()
  await expect(card(page, 'Room')).not.toContainText('changed'); await expect(card(page, 'Room')).toContainText('Desk speakers, room')
  await expect(page.getByRole('switch', { name: 'Room on' })).toBeChecked()
})
