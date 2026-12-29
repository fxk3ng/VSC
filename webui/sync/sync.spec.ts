import { expect, test, type Browser, type Page } from '@playwright/test'
import { measurement, startEngine } from '../pictures/stage'

// Two pages on one engine, like the window on the Mac and a phone: what is changed on one is
// seen on the other, soon, both ways, and nothing gets lost.
const wired = (send: Awaited<ReturnType<typeof startEngine>>['send']) => send('/api/routing', { matrix: Array.from({ length: 16 }, (_, i) => Array.from({ length: 16 }, (_, o) => o === i % 2)) })      // 16 wires
const SOON = 1000                                          // far more than it takes, for a busy computer
const nav = (p: Page, v: string) => p.getByRole('navigation', { name: 'View' }).getByRole('button', { name: v, exact: true }).click()
const both = async (ps: Page[], v: string) => { for (const p of ps) await nav(p, v) }
const band = (frequency: number, gainDb: number) => ({ enabled: true, type: 0, frequency, gainDb, q: 1 })
const point = (p: Page, n = 1) => p.locator('.plot').getByRole('slider', { name: new RegExp(`^Band ${n}\\b`) }), says = (p: Page, n = 1) => point(p, n).getAttribute('aria-valuetext')
const undo = (p: Page) => p.getByRole('button', { name: 'Undo', exact: true })
const mode = (p: Page, name: string) => p.getByRole('group', { name: 'Listen with' }).getByRole('button', { name })
const middle = async (l: ReturnType<Page['locator']>) => { const b = (await l.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const }

async function two(browser: Browser, prepare?: (send: Awaited<ReturnType<typeof startEngine>>['send']) => Promise<unknown>) {
  const s = await startEngine(false), errors: string[] = []
  await prepare?.(s.send)
  const open = async () => {
    const c = await browser.newContext(); await c.addInitScript(() => localStorage.setItem('vsc.tour', 'seen'))
    const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.goto(s.base); await expect(p.getByRole('status').filter({ hasText: 'phones' }).or(p.getByRole('navigation', { name: 'View' })).first()).toBeVisible(); return p
  }
  const pages = [await open(), await open()] as const
  return { ...s, pages, close: async () => { for (const p of pages) await p.context().close(); await s.stop(); expect(errors).toEqual([]) } }
}

test('the EQ: a point, the switch, a preset and Undo', async ({ browser }) => {
  const s = await two(browser, (send) => send('/api/eq', { global: [band(1000, 3), band(5000, -2)], channels: [], on: true, label: 'Start' })), [mac, phone] = s.pages
  try {
    await expect.poll(() => says(phone)).toContain('+3.0 dB')
    await point(mac).focus(); await mac.keyboard.press('ArrowUp'); await expect.poll(() => says(phone), { timeout: SOON }).toContain('+3.5 dB')
    await point(phone, 2).focus(); await phone.keyboard.press('ArrowDown'); await expect.poll(() => says(mac, 2), { timeout: SOON }).toContain('−2.5 dB')
    expect(await says(mac)).toContain('+3.5 dB')                                                 // the other point stayed where it was moved to
    // The last change goes back, whoever made it, and one step before that, too.
    await undo(mac).click(); await expect.poll(() => says(phone, 2), { timeout: SOON }).toContain('−2.0 dB'); expect(await says(mac)).toContain('+3.5 dB')
    await undo(mac).click(); await expect.poll(() => says(phone), { timeout: SOON }).toContain('+3.0 dB'); await expect(undo(mac)).toBeDisabled()

    const on = (p: Page) => p.getByRole('switch', { name: 'Headphones on' })
    await on(phone).click({ position: { x: 5, y: 5 } }); await expect(on(mac)).not.toBeChecked({ timeout: SOON }); await on(mac).click({ position: { x: 5, y: 5 } }); await expect(on(phone)).toBeChecked({ timeout: SOON })
    await s.send('/api/presets/save', { name: 'Evening' }); await phone.getByRole('tab', { name: 'Your presets' }).click(); await expect(phone.getByRole('list', { name: 'Presets' }).or(phone.locator('main')).getByText('Evening').first()).toBeVisible({ timeout: SOON })
  } finally { await s.close() }
})

test('a drag is followed on the way, and a point that is held stays in the hand', async ({ browser }) => {
  const s = await two(browser, (send) => send('/api/eq', { global: [band(1000, 0)], channels: [], on: true })), [mac, phone] = s.pages
  try {
    const [x, y] = await middle(point(mac)), seen = new Set<string | null>()
    await mac.mouse.move(x, y); await mac.mouse.down()
    for (let i = 1; i <= 60; i++) { await mac.mouse.move(x, y - i); await mac.waitForTimeout(12); if (i % 3 === 0) seen.add(await says(phone)) }
    expect(seen.size).toBeGreaterThan(4)                                                         // not only where it ended
    // While it is held here, the other device changes the switch. The point goes on moving.
    await phone.getByRole('switch', { name: 'Headphones on' }).click({ position: { x: 5, y: 5 } }); await mac.waitForTimeout(300)
    await mac.mouse.move(x, y - 90, { steps: 5 }); await mac.mouse.up()
    const end = await says(mac); await expect.poll(() => says(phone), { timeout: SOON }).toBe(end); await expect(mac.getByRole('switch', { name: 'Headphones on' })).not.toBeChecked()
    await undo(phone).click(); await expect.poll(() => says(mac), { timeout: SOON }).toContain(' 0.0 dB')     // one step, however long it took
  } finally { await s.close() }
})

test('Routing: two faders at the same time, wires, and Undo', async ({ browser }) => {
  const s = await two(browser, wired), [mac, phone] = s.pages, field = (p: Page, n: string) => p.getByRole('textbox', { name: `${n} volume in dB` }), fader = (p: Page, n: string) => p.getByRole('slider', { name: `${n} volume` })
  try {
    await both([mac, phone], 'Routing'); await expect(field(phone, 'Source 1')).toHaveValue('0.0')
    const [ax, ay] = await middle(fader(mac, 'Source 1')), [bx, by] = await middle(fader(phone, 'Source 2'))
    await mac.mouse.move(ax, ay); await mac.mouse.down(); await phone.mouse.move(bx, by); await phone.mouse.down()
    for (let i = 1; i <= 30; i++) { await Promise.all([mac.mouse.move(ax, ay + i), phone.mouse.move(bx, by + 2 * i)]); await mac.waitForTimeout(12) }
    await mac.mouse.up(); await phone.mouse.up()
    const one = await field(mac, 'Source 1').inputValue(), two_ = await field(phone, 'Source 2').inputValue(); expect(one).not.toBe('0.0'); expect(two_).not.toBe('0.0')
    await expect(field(phone, 'Source 1')).toHaveValue(one, { timeout: SOON }); await expect(field(mac, 'Source 2')).toHaveValue(two_, { timeout: SOON })
    const c = await s.send('/api/routing'); expect(20 * Math.log10(c.inputs[0].gain)).toBeCloseTo(+one, 1); expect(20 * Math.log10(c.inputs[1].gain)).toBeCloseTo(+two_, 1)

    await mac.getByRole('button', { name: '1:1' }).click(); await expect(phone.locator('[data-wire]')).toHaveCount(2, { timeout: SOON }); await expect(phone.getByRole('button', { name: '1:1' })).toHaveAttribute('aria-pressed', 'true')
    await undo(phone).click(); await expect(mac.locator('[data-wire]')).toHaveCount(16, { timeout: SOON }); await expect(field(mac, 'Source 1')).toHaveValue(one)
    await phone.getByRole('button', { name: 'Dim', exact: true }).click(); await expect(mac.getByRole('button', { name: 'Dim', exact: true })).toHaveAttribute('aria-pressed', 'true', { timeout: SOON })
  } finally { await s.close() }
})

test('another mode brings its own EQ to both, and no step that would take it to the wrong output', async ({ browser }) => {
  const s = await two(browser, async (send) => { await send('/api/eq', { global: [band(1000, 3)], channels: [], on: true, label: 'Phones' }) }), [mac, phone] = s.pages
  try {
    await point(phone).focus(); await phone.keyboard.press('ArrowUp'); await expect.poll(() => says(mac), { timeout: SOON }).toContain('+3.5 dB'); await expect(undo(mac)).toBeEnabled()
    await mode(mac, '2.0').click(); await expect(mode(phone, '2.0')).toHaveAttribute('aria-pressed', 'true', { timeout: SOON }); await expect(point(phone)).toHaveCount(0, { timeout: SOON })
    await phone.waitForTimeout(500); for (const p of [mac, phone]) await expect(undo(p)).toBeDisabled()
    await mode(phone, 'Headphones').click(); await expect.poll(() => says(mac).catch(() => ''), { timeout: SOON }).toContain('+3.5 dB'); await phone.waitForTimeout(500); for (const p of [mac, phone]) await expect(undo(p)).toBeDisabled()

    await mode(mac, 'Multichannel').click(); await expect(mode(phone, 'Multichannel')).toHaveAttribute('aria-pressed', 'true', { timeout: SOON }); await both([mac, phone], 'Loudspeakers')
    const upmix = (p: Page) => p.getByRole('switch', { name: 'Upmix on' }), even = (p: Page) => p.getByRole('checkbox', { name: /As loud as stereo/ })
    await even(mac).click({ position: { x: 5, y: 5 } }); await expect(even(phone)).toBeChecked({ timeout: SOON }); await undo(phone).click(); await expect(even(mac)).not.toBeChecked({ timeout: SOON })
    await upmix(phone).click({ position: { x: 5, y: 5 } }); await expect(upmix(mac)).not.toBeChecked({ timeout: SOON })
  } finally { await s.close() }
})

test('a page that was in the background is up to date before anything can be changed', async ({ browser }) => {
  const s = await two(browser, wired), [mac, phone] = s.pages, hide = (p: Page, on: boolean) => p.evaluate((h) => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => h }); document.dispatchEvent(new Event('visibilitychange')) }, on)
  try {
    await both([mac, phone], 'Routing'); await hide(phone, true); await phone.waitForTimeout(400)
    await expect(phone.locator('[data-wire]')).toHaveCount(16); await mac.getByRole('button', { name: '1:1' }).click(); await phone.waitForTimeout(700); await expect(phone.locator('[data-wire]')).toHaveCount(16)      // asleep
    await hide(phone, false); await expect(phone.locator('[data-wire]')).toHaveCount(2, { timeout: 400 })
  } finally { await s.close() }
})

// What a page sends itself, by address.
const sends = (p: Page) => { const l: string[] = []; p.on('request', (r) => { if (r.method() === 'POST') l.push(new URL(r.url()).pathname) }); return l }

test('a measurement tuned on one device: only that one sends the filters', async ({ browser }) => {
  const file = measurement()                            // takes seconds, and the engine closes a connection that is idle for 5 s
  const s = await two(browser, async (send) => { await send('/api/listening', { mode: 'loudspeakers' }); await send('/api/measurements/file?name=Desk', file) }), [mac, phone] = s.pages
  try {
    for (const p of [mac, phone]) { await p.getByRole('tab', { name: 'Measurement' }).click(); await p.getByRole('button', { name: /^Desk/ }).first().click(); await p.waitForTimeout(1200) }       // choosing it plays it
    const curve = (p: Page, n: string) => p.getByRole('button', { name: n, exact: true }), label = async () => (await s.send('/api/eq')).preset
    await curve(mac, 'Warm').click(); await expect.poll(label).toContain('Warm'); await expect(curve(phone, 'Warm')).toHaveAttribute('aria-pressed', 'true', { timeout: 2 * SOON })
    await curve(phone, 'Neutral').click(); await expect.poll(label).toContain('Neutral'); await expect(curve(mac, 'Neutral')).toHaveAttribute('aria-pressed', 'true', { timeout: 2 * SOON })
    await mac.waitForTimeout(900)                                                                // the choice is stored with the measurement after a moment
    await curve(mac, 'Warm').click(); await expect.poll(label).toContain('Warm'); await mac.waitForTimeout(900)

    // Chosen on the Mac, tuned on the phone.
    const fromMac = sends(mac), fromPhone = sends(phone)
    await phone.getByText('Limits', { exact: true }).locator('..').getByText('Change').click(); const most = phone.getByLabel('Largest boost in dB')
    for (const v of ['1', '6', '2', '0']) { await most.fill(v); await most.press('Enter'); await phone.waitForTimeout(250) }
    await phone.waitForTimeout(1500)
    expect(fromPhone.filter((u) => u === '/api/eq').length).toBeGreaterThan(0); expect(fromMac).toEqual([])
    const n = fromPhone.length; await phone.waitForTimeout(1000); expect(fromPhone.length).toBe(n)  // and it comes to rest
    expect((await s.send('/api/eq')).global.every((b: any) => b.gainDb <= 0.05)).toBe(true)      // no boost: what the phone asked for last
  } finally { await s.close() }
})

test('what one page changes itself does not come back as a change from elsewhere', async ({ browser }) => {
  const s = await two(browser), [mac] = s.pages, rest = () => mac.waitForTimeout(700)
  try {
    await rest(); const n = await mac.locator('.strip').count(); await mac.getByRole('button', { name: 'Add band' }).click(); await rest()
    await point(mac).focus(); for (let i = 0; i < 7; i++) await mac.keyboard.press('ArrowRight'); await rest()
    const q = mac.getByLabel('Band 1 Q', { exact: true }); await q.fill('0.333333'); await q.press('Enter'); await rest()
    for (let i = 0; i < 3; i++) { await expect(undo(mac)).toBeEnabled(); await undo(mac).click(); await rest() }
    await expect(undo(mac)).toBeDisabled(); await expect(mac.locator('.strip')).toHaveCount(n)

    await nav(mac, 'Routing'); const f = mac.getByRole('slider', { name: 'Source 1 volume' }); await f.focus(); for (let i = 0; i < 5; i++) await mac.keyboard.press('ArrowDown'); await rest()
    await undo(mac).click(); await rest(); await expect(undo(mac)).toBeDisabled(); expect((await s.send('/api/routing')).inputs[0].gain).toBe(1)
  } finally { await s.close() }
})

test('the microphone, ducking, scenes and the remote control itself', async ({ browser }) => {
  const s = await two(browser), [mac, phone] = s.pages
  try {
    await both([mac, phone], 'Microphone'); for (const p of [mac, phone]) await p.getByRole('button', { name: /^Microphone EQ/ }).click(); const n = await mac.locator('.strip').count(); await mac.getByRole('button', { name: 'Add band' }).click(); await expect(phone.locator('.strip')).toHaveCount(n + 1, { timeout: SOON })
    await undo(phone).click(); await expect(mac.locator('.strip')).toHaveCount(n, { timeout: SOON })
    // In the test mode the engine hears no apps: one that both pages know.
    let gain = 1; for (const p of [mac, phone]) {
      await p.route('**/api/app-mixer', (r) => r.fulfill({ json: { available: true, accessibility: true, apps: [{ id: 1, pid: 1, name: 'Player', bundleId: 'com.player', icon: '', level: 0, gain, transport: 'none', inUse: true }] } }))
      await p.route('**/api/app-mixer/gain', (r) => { gain = r.request().postDataJSON().gain; return r.fulfill({ json: {} }) })
    }
    await both([mac, phone], 'Apps'); const vol = (p: Page) => p.getByRole('slider', { name: /^Player.*volume|^Volume of Player/i }), v = (p: Page) => vol(p).evaluate((x: HTMLInputElement) => x.value || x.getAttribute('aria-valuenow'))
    await vol(mac).focus(); await mac.keyboard.press('ArrowLeft'); await expect.poll(async () => await v(phone) === await v(mac) && gain < 1, { timeout: 2 * SOON }).toBe(true)
    await vol(phone).focus(); for (let k = 0; k < 6; k++) await phone.keyboard.press('ArrowLeft'); await phone.waitForTimeout(200); await expect.poll(async () => await v(mac) === await v(phone), { timeout: 2 * SOON }).toBe(true)
    const duck = (p: Page) => p.getByRole('checkbox', { name: 'Ducking', exact: true }), db = (p: Page) => p.getByLabel('Ducking in dB')
    const on = await duck(mac).isChecked(); if (!on) await duck(mac).click({ position: { x: 5, y: 5 } }); await expect(duck(phone)).toBeChecked({ timeout: SOON })
    await db(phone).fill('20'); await db(phone).press('Enter'); await expect(db(mac)).toHaveValue('20', { timeout: SOON })
    await s.send('/api/scenes/save', { name: 'Film' }); for (const p of [mac, phone]) await expect(p.getByRole('button', { name: 'Film', exact: true })).toBeVisible({ timeout: SOON })
  } finally { await s.close() }
})

test('at rest there is little traffic, and nothing is sent', async ({ browser }) => {
  const s = await two(browser, (send) => send('/api/listening', { mode: 'multichannel' })), [mac, phone] = s.pages
  try {
    await both([mac, phone], 'Loudspeakers'); await phone.waitForTimeout(2500)
    const all: string[] = [], posts = [mac, phone].map(sends); phone.on('request', (r) => all.push(new URL(r.url()).pathname)); await phone.waitForTimeout(3000)
    const looks = all.filter((u) => u === '/api/changes').length; console.log(`in 3 s at rest: ${all.length} requests, ${looks} of them for news`, all.reduce((o, u) => ({ ...o, [u]: (o[u] ?? 0) + 1 }), {} as Record<string, number>))
    expect(looks).toBeGreaterThan(5); expect(looks).toBeLessThan(16); expect(posts.flat()).toEqual([])
  } finally { await s.close() }
})

test('a request that hangs from before the phone fell asleep does not hold it up', async ({ browser }) => {
  const s = await two(browser, wired), [mac, phone] = s.pages, hide = (p: Page, on: boolean) => p.evaluate((h) => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => h }); document.dispatchEvent(new Event('visibilitychange')) }, on)
  try {
    await both([mac, phone], 'Routing'); let hung = 0
    await phone.route('**/api/changes', async (r) => { if (hung++) await r.continue() })           // the first one never gets an answer
    await expect.poll(() => hung).toBe(1); await hide(phone, true)
    await expect(phone.locator('[data-wire]')).toHaveCount(16); await mac.getByRole('button', { name: '1:1' }).click(); await mac.waitForTimeout(300); await hide(phone, false)
    await expect(phone.locator('[data-wire]')).toHaveCount(2, { timeout: SOON })
  } finally { await s.close() }
})

test('one change is one step for Undo, on the device that made it and on the other', async ({ browser }) => {
  const s = await two(browser, async (send) => { await send('/api/listening', { mode: 'loudspeakers' }); await wired(send) }), [mac, phone] = s.pages
  const state = async () => { const r = await s.send('/api/routing'), u = await s.send('/api/speakers'); return JSON.stringify([r.inputs, r.outputs, r.matrix, r.master, u.speakers, u.subs, u.layout, u.sub, u.even, u.centre, u.crossover, u.custom]) }
  try {
    await both([mac, phone], 'Routing')
    const all = (p: Page, name = 'All to L/R') => p.getByRole('button', { name }).click()
    await expect(mac.getByRole('button', { name: 'All to L/R' })).toHaveCount(0)                  // only for more than two loudspeakers
    const was = await state()
    for (const [by, other] of [[mac, phone], [phone, mac]]) {
      await all(by, '1:1'); await expect.poll(state).not.toBe(was); await expect(undo(other)).toBeEnabled({ timeout: SOON }); await by.waitForTimeout(600)
      await undo(other).click(); await expect.poll(state, { message: 'one step takes it back' }).toBe(was); await other.waitForTimeout(400); await expect(undo(other)).toBeDisabled()
      await mac.reload(); await phone.reload(); await both([mac, phone], 'Routing')
    }
    await mode(mac, 'Multichannel').click(); await expect(mode(phone, 'Multichannel')).toHaveAttribute('aria-pressed', 'true', { timeout: SOON }); await both([mac, phone], 'Routing'); await phone.waitForTimeout(600)
    const many = await state()
    for (const [what, act] of [['all wires', () => all(mac)], ['a fader', async () => { await mac.getByRole('slider', { name: 'Centre volume', exact: true }).focus(); await mac.keyboard.press('ArrowDown') }]] as const) {
      await act(); await expect.poll(state, { message: what }).not.toBe(many); await expect(undo(phone), what).toBeEnabled({ timeout: SOON }); await mac.waitForTimeout(600)
      await undo(phone).click(); await expect.poll(state, { message: `${what}: one step takes it back` }).toBe(many); await phone.waitForTimeout(400); await expect(undo(phone), what).toBeDisabled()
      await mac.reload(); await phone.reload(); await both([mac, phone], 'Routing'); await phone.waitForTimeout(300)
    }
  } finally { await s.close() }
})

test('an EQ that is being dragged while another device changes the mode does not end up in the other mode', async ({ browser }) => {
  const s = await two(browser, (send) => send('/api/eq', { global: [band(1000, 0)], channels: [], on: true, label: 'Phones' })), [mac, phone] = s.pages
  try {
    const [x, y] = await middle(point(phone)); await phone.mouse.move(x, y); await phone.mouse.down(); let i = 0
    const pull = async (n: number) => { for (let k = 0; k < n; k++) { await phone.mouse.move(x, y - 20 - 15 * Math.sin(i++ / 4)); await phone.waitForTimeout(12) } }
    await pull(15); await mode(mac, '2.0').click(); await pull(60); await phone.mouse.up(); await phone.waitForTimeout(600)
    const now = await s.send('/api/eq'); expect(now.place).toMatch(/desk$/); expect(now.global).toEqual([]); expect(now.preset).toBe('')
    await expect(mode(phone, '2.0')).toHaveAttribute('aria-pressed', 'true'); await expect(point(phone)).toHaveCount(0)
    await mode(phone, 'Headphones').click(); await expect.poll(async () => (await s.send('/api/eq')).global.length).toBe(1)
    // And the page can change the sound of the new mode as before.
    await point(phone).focus(); await phone.keyboard.press('ArrowUp'); await expect.poll(() => says(mac), { timeout: SOON }).toBe(await says(phone)); await mode(mac, '2.0').click(); await expect(point(phone)).toHaveCount(0, { timeout: SOON })
    await phone.getByRole('button', { name: 'Add band' }).click(); await expect.poll(async () => (await s.send('/api/eq')).global.length).toBe(1)
  } finally { await s.close() }
})

test('switched on here and off again on another device, before this page looks', async ({ browser }) => {
  const s = await two(browser, (send) => send('/api/eq', { global: [band(1000, 3)], channels: [], on: true })), [mac] = s.pages
  try {
    await mac.waitForTimeout(2500)                                                               // it looks less often at rest
    const dim = mac.getByRole('button', { name: 'Dim', exact: true }), on = mac.getByRole('switch', { name: 'Headphones on' })
    for (let i = 0; i < 4; i++) {
      await nav(mac, 'Routing'); let done = mac.waitForResponse((r) => r.url().endsWith('/api/monitor') && r.request().method() === 'POST')
      await dim.click(); await done; await s.send('/api/monitor', { dim: false }); await expect(dim).toHaveAttribute('aria-pressed', 'false', { timeout: SOON })
      await nav(mac, 'EQ'); done = mac.waitForResponse((r) => r.url().endsWith('/api/eq/bypass'))
      await on.click({ position: { x: 5, y: 5 } }); await done; await s.send('/api/eq/bypass', { on: false }); await expect(on).toBeChecked({ timeout: SOON }); await mac.waitForTimeout(i * 90)
    }
    // An EQ point, moved here and put back by the other device.
    await point(mac).focus(); const done = mac.waitForResponse((r) => r.url().endsWith('/api/eq') && r.request().method() === 'POST'); await mac.keyboard.press('ArrowUp'); await done
    await s.send('/api/eq', { global: [band(1000, 3)], channels: [] }); await expect.poll(() => says(mac), { timeout: SOON }).toContain('+3.0 dB')
  } finally { await s.close() }
})

test('Undo takes back all that another device changed in quick succession, wires and faders apart', async ({ browser }) => {
  const s = await two(browser), [mac] = s.pages, r = () => s.send('/api/routing'), gains = (c: any) => c.inputs.slice(0, 3).map((x: any) => +x.gain.toFixed(2))
  try {
    await nav(mac, 'Routing'); await mac.waitForTimeout(400); const was = await r(), strip = (gain: number) => ({ gain, phase: false })
    // Two faders in turns, then a wire, all within half a second.
    for (let i = 1; i <= 6; i++) { await s.send('/api/routing', { inputs: i % 2 ? [strip(1 - i / 20)] : [null, strip(1 - i / 20)] }); await mac.waitForTimeout(70) }
    await s.send('/api/routing', { matrix: [Array.from({ length: was.matrix[0].length }, () => true)] }); await expect(mac.locator('[data-wire^="0-"]')).toHaveCount(was.numOutputs, { timeout: SOON })
    expect(gains(await r())).toEqual([.75, .7, 1])
    await undo(mac).click(); await expect.poll(async () => (await r()).matrix).toEqual(was.matrix); expect(gains(await r())).toEqual([.75, .7, 1])
    await undo(mac).click(); await expect.poll(async () => gains(await r())).toEqual([1, 1, 1]); await mac.waitForTimeout(400); await expect(undo(mac)).toBeDisabled()
  } finally { await s.close() }
})

test('the input format: the usual mix, levels, wires, channels and Undo, on both', async ({ browser }) => {
  const s = await two(browser), [mac, phone] = s.pages, api = () => s.send('/api/source'), format = (p: Page) => p.getByRole('combobox', { name: 'Input format' }), order = (p: Page) => p.getByRole('combobox', { name: 'Channels', exact: true })
  const level = (p: Page, n: string) => p.getByRole('textbox', { name: `${n} in dB` }), carries = (p: Page, n: number) => p.getByRole('combobox', { name: `Channel ${n} carries` }), usual = (p: Page) => p.getByRole('button', { name: 'Usual mix' })
  try {
    await both([mac, phone], 'Routing'); await expect(format(mac)).toHaveValue('auto'); await expect(order(mac)).toBeDisabled(); await expect(mac.getByRole('checkbox', { name: 'Same loudness' })).toBeDisabled()
    await format(mac).selectOption('5.1.4'); await expect(format(phone)).toHaveValue('5.1.4', { timeout: SOON }); await expect(phone.locator('[data-wire]')).toHaveCount(10)
    await expect(level(mac, 'Surround left to left')).toHaveValue('-3.0'); await expect(level(mac, 'LFE to left')).toHaveValue(''); await expect(mac.getByRole('checkbox', { name: 'Same loudness' })).toBeChecked()

    // A level, by hand. Nonsense and Escape change nothing, an empty field disconnects.
    await level(mac, 'Surround left to left').fill('-6,5'); await mac.keyboard.press('Enter'); await expect(level(phone, 'Surround left to left')).toHaveValue('-6.5', { timeout: SOON }); expect((await api()).own).toEqual({ 'Ls>L': -6.5 })
    await level(mac, 'Centre to left').fill('loud'); await mac.keyboard.press('Enter'); await level(mac, 'Centre to left').fill('-20'); await mac.keyboard.press('Escape'); await expect(level(mac, 'Centre to left')).toHaveValue('-3.0'); expect((await api()).own).toEqual({ 'Ls>L': -6.5 })
    await level(phone, 'Top left to left').fill(''); await phone.keyboard.press('Enter'); await expect(mac.locator('[data-wire="6-0"]')).toHaveCount(0, { timeout: SOON }); await expect(mac.locator('[data-wire]')).toHaveCount(9)
    // A wire: the usual level where there is one, else as it is.
    await mac.getByRole('button', { name: 'Connect Channel 7, Top left' }).focus(); for (const k of ['Enter', 'Enter']) await mac.keyboard.press(k); await expect(level(mac, 'Top left to left')).toHaveValue('-3.0'); await mac.keyboard.press('ArrowRight'); await mac.keyboard.press('Enter'); await expect(level(phone, 'Top left to right')).toHaveValue('0.0', { timeout: SOON }); await mac.keyboard.press('Escape')
    const c = await s.send('/api/routing'); expect(c.matrix.flat().filter(Boolean)).toHaveLength(2)                                                                        // those of Routing are still there
    await undo(mac).click(); await expect(level(phone, 'Top left to right')).toHaveValue('', { timeout: SOON }); await undo(mac).click(); await expect(level(phone, 'Top left to left')).toHaveValue('', { timeout: SOON })
    await usual(phone).click(); await expect(usual(mac)).toBeDisabled({ timeout: SOON }); expect((await api()).own).toEqual({}); await undo(phone).click(); await expect.poll(async () => (await api()).own).toEqual({ 'Ls>L': -6.5, 'Tl>L': null })

    // The channels: in the order of films, then two of them swapped.
    await order(mac).selectOption('film'); await expect(carries(phone, 2)).toHaveValue('C', { timeout: SOON }); await carries(phone, 2).selectOption('R'); await expect(carries(mac, 3)).toHaveValue('C', { timeout: SOON }); await expect(order(mac)).toHaveValue('own')
    await undo(phone).click(); await expect(order(mac)).toHaveValue('film', { timeout: SOON })
    await mac.getByRole('checkbox', { name: 'Same loudness' }).uncheck(); await expect(phone.getByRole('checkbox', { name: 'Same loudness' })).not.toBeChecked({ timeout: SOON }); await undo(mac).click(); await expect.poll(async () => (await api()).even).toBe(true)
    // Back to nothing said, and from there to all of it.
    await format(mac).selectOption('auto'); await expect(phone.locator('[data-wire]')).toHaveCount(2, { timeout: SOON }); await expect(mac.getByRole('region', { name: 'Mix' })).toHaveCount(0)
    await undo(mac).click(); await expect(order(mac)).toHaveValue('film'); await expect.poll(async () => (await api()).own).toEqual({ 'Ls>L': -6.5, 'Tl>L': null }); await expect(carries(phone, 6)).toHaveValue('Sub', { timeout: SOON })

    // More loudspeakers: a mix of their own.
    await mode(mac, 'Multichannel').click(); await expect.poll(async () => (await api()).to.length).toBeGreaterThan(4); expect((await api()).own).toEqual({}); await s.send('/api/speakers', { layout: '5+4', sub: true })
    await mac.getByRole('tab', { name: 'Apps to signals' }).click(); await expect(mac.locator('[data-wire]')).toHaveCount(10); await expect(mac.getByRole('region', { name: 'Mix' }).getByRole('row')).toHaveCount(11)
    await format(mac).selectOption('5.1'); await expect(mac.getByText('The upmix makes Tl, Tr, Tbl, Tbr.')).toBeVisible()
  } finally { await s.close() }
})
