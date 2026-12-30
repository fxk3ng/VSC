import { test, expect, type Page } from '@playwright/test'

// A finger on a phone: what it touches while it scrolls stays as it is, and what it means to move moves.
test.describe.configure({ timeout: 15000 })
test.use({ viewport: { width: 412, height: 800 }, hasTouch: true, isMobile: true })

const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
const kept = { device: 'mon', deviceName: 'Monitors', label: '' }
const bands = [{ enabled: true, type: 1, frequency: 105, gainDb: 4.5, q: 0.7 }, { enabled: true, type: 0, frequency: 900, gainDb: -4, q: 1 }, { enabled: true, type: 0, frequency: 3400, gainDb: 6, q: 3 }]
async function open(page: Page, query = '', height = 800, channels = 2) {
  await page.setViewportSize({ width: 412, height })
  const sent: { path: string; body: any }[] = []
  let routing: any = { master: 1, inputs: strips(2), outputs: strips(2), numInputs: 2, numOutputs: 2, matrix: [[true, false], [false, true]] }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any) => route.fulfill({ json: d })
    if (route.request().method() === 'POST') { const body = route.request().postDataJSON(); sent.push({ path, body }); if (path === '/api/routing') return json(routing = { ...routing, ...body }); return json({}) }
    if (path === '/api/eq') return json({ global: bands, channels: strips(channels).map(() => []), numChannels: channels, bypass: false, preset: 'DT 770 Pro' })
    if (path === '/api/output-profile') return json({ device: 'mon', preset: 'DT 770 Pro', listening: { now: channels > 2 ? 'multichannel' : 'headphones', headphones: kept, loudspeakers: kept, multichannel: kept } })
    if (path === '/api/routing') return json(routing)
    if (path === '/api/app-mixer') return json({ available: true, accessibility: true, apps: Array.from({ length: 12 }, (_, i) => ({ id: i + 1, pid: 100 + i, name: `App ${i + 1}`, icon: '', level: 0.3, gain: 0.5, transport: 'none' })) })
    if (path === '/api/app-mixer/levels') return json({ levels: {} })
    if (path === '/api/browser/tabs') return json({ browsers: [] })
    return json({})
  })
  page.on('pageerror', (e) => sent.push({ path: 'ERROR', body: e.message }))
  await page.goto(`/${query}`); await page.locator('main, .settings').first().waitFor({ timeout: 5000 }); await page.waitForTimeout(500)
  expect(sent.filter((s) => s.path === 'ERROR')).toEqual([])
  return sent
}
// A real touch, from the browser's own input, so that it decides about scrolling as on a phone.
async function swipe(page: Page, x: number, y: number, dx: number, dy: number, steps = 10) {
  const c = await page.context().newCDPSession(page), at = (i: number) => [{ x: x + dx * i / steps, y: y + dy * i / steps }]
  await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) })
  for (let i = 1; i <= steps; i++) { await c.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(i) }); await page.waitForTimeout(12) }
  await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await page.waitForTimeout(150); await c.detach()
}
const middle = async (page: Page, name: string | RegExp, role: 'slider' | 'img' = 'slider') => { const b = (await page.getByRole(role, { name }).first().boundingBox())!; return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width } }
const scrolled = (page: Page) => page.evaluate(() => window.scrollY)
const gains = (sent: { path: string }[]) => sent.filter((s) => /gain|routing$|\/eq$/.test(s.path))

for (const [name, dx, dy] of [['straight up', 0, -300], ['slanting', 90, -260], ['fast', 20, -400]] as const) test(`a swipe ${name} over the fader of an app scrolls and leaves it alone`, async ({ page }) => {
  const sent = await open(page, '?app=apps'), f = await middle(page, /App 6/)
  await swipe(page, f.x - 60, f.y, dx, dy, name === 'fast' ? 4 : 12)
  expect(await scrolled(page)).toBeGreaterThan(120); expect(gains(sent)).toEqual([])
})
test('sideways moves the fader from where it is, without scrolling', async ({ page }) => {
  const sent = await open(page, '?app=apps'), f = await middle(page, /App 3/)
  await swipe(page, 60, f.y, 80, 6)                                      // the finger starts far away from the knob
  await expect.poll(() => gains(sent).length).toBeGreaterThan(0); expect(await scrolled(page)).toBe(0)
  const last = (gains(sent).at(-1) as any).body.gain; expect(last).toBeGreaterThan(0.5); expect(last).toBeLessThan(1.99)
})
test('a tap on a fader changes nothing', async ({ page }) => {
  const sent = await open(page, '?app=apps'), f = await middle(page, /App 3/)
  await page.touchscreen.tap(60, f.y); await page.waitForTimeout(200); expect(gains(sent)).toEqual([])
})
test('the EQ: a swipe over the plot scrolls, a point follows the finger', async ({ page }) => {
  const sent = await open(page, '?app=eq', 640), plot = (await page.locator('.plot').boundingBox())!, top = (id: number) => page.locator('.plot .handle').nth(id).boundingBox()
  await swipe(page, plot.x + plot.width * 0.42, plot.y + 210, 0, -190); const end = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)
  expect(end).toBeGreaterThan(40); expect(await scrolled(page)).toBeGreaterThan(Math.min(end, 120) - 5); expect(gains(sent)).toEqual([])
  await page.evaluate(() => window.scrollTo(0, 0)); const b = (await top(2))!
  await swipe(page, b.x + b.width / 2 + 9, b.y + b.height / 2 + 9, 0, 50); expect(await scrolled(page)).toBe(0)
  await expect.poll(() => (gains(sent).at(-1) as any)?.body.global[2].gainDb).toBeLessThan(5)
  expect((gains(sent).at(-1) as any).body.global[2].gainDb).toBeGreaterThan(0); expect((gains(sent).at(-1) as any).body.global[2].frequency / 3400).toBeCloseTo(1, 1)      // no jump to the finger
})
test('the EQ has one band at a time', async ({ page }) => {
  const sent = await open(page, '?app=eq'), nr = page.getByRole('group', { name: 'Bands' })
  await nr.getByRole('button', { name: 'Band 3', exact: true }).tap(); await expect(page.getByRole('region', { name: 'Band 3' })).toBeVisible(); await expect(page.locator('.strip')).toHaveCount(1)
  const f = await middle(page, 'Band 3 gain fader'); await swipe(page, f.x, f.y, -40, 0)
  await expect.poll(() => (gains(sent).at(-1) as any)?.body.global[2].gainDb).toBeLessThan(5)
})
test('the EQ of many loudspeakers: their row scrolls under Live, and no name is cut off', async ({ page }) => {
  await open(page, '?app=eq', 800, 8); const live = page.getByRole('button', { name: 'Live', exact: true }), box = (await live.boundingBox())!, row = page.locator('.edit-row')
  expect(await row.evaluate((r) => r.scrollWidth - r.clientWidth)).toBeGreaterThan(100); expect(box.x + box.width).toBeLessThanOrEqual(412)
  expect(await live.evaluate((b) => getComputedStyle(b).backgroundColor)).toMatch(/^rgb\(/)                       // not see-through
  await swipe(page, 200, box.y + box.height / 2, -150, 0); expect(await row.evaluate((r) => r.scrollLeft)).toBeGreaterThan(60)
  await page.setViewportSize({ width: 360, height: 800 })
  for (const n of await page.locator('.card strong').all()) expect(await n.evaluate((x) => x.scrollWidth - x.clientWidth), (await n.textContent())!).toBeLessThanOrEqual(0)
})
test('Routing: tap a source and an output to connect them, and scroll over the rest', async ({ page }) => {
  const sent = await open(page, '?app=routing')
  const dot = (await page.locator('.routing circle.grip').first().boundingBox())!; await page.touchscreen.tap(dot.x + dot.width / 2 + 8, dot.y + dot.height / 2 + 8); await page.getByRole('button', { name: 'Connect to Right' }).tap()
  await expect.poll(() => sent.filter((s) => s.path === '/api/routing').at(-1)?.body.matrix?.[0]).toEqual([true, true])
  const before = sent.length, r = (await page.locator('.routing svg').first().boundingBox())!
  await swipe(page, r.x + r.width / 2, r.y + 150, 0, -140); expect(await scrolled(page)).toBeGreaterThan(40); expect(sent.length).toBe(before)
})
test('in the app a page is alone, and says its name', async ({ page }) => {
  for (const [q, name] of [['eq', 'Equalizer'], ['routing', 'Routing'], ['mic', 'Microphone'], ['apps', 'Scenes and ducking'], ['settings', 'Settings']]) {
    await open(page, `?app=${q}`); await expect(page).toHaveTitle(`${name} · VSC`)
    await expect(page.locator('.bar')).toHaveCount(0); await expect(page.getByText('New here?')).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${q} fits`).toBeLessThanOrEqual(0)
  }
})
test('in the browser of a phone the bar has two rows', async ({ page }) => {
  await open(page); expect((await page.locator('.bar').boundingBox())!.height).toBeLessThan(115); await expect(page).toHaveTitle('VSC')
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
})
