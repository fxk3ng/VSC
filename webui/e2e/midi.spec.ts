import { test, expect, type Page } from '@playwright/test'

// How assigning faders to a MIDI device looks, in every size. That it works is tested with the real
// engine: sync/midi.spec.ts.
const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
const LINK = { target: 'out:master', label: 'Master', device: 'nanoKONTROL2', deviceId: 'desk', channel: 0, number: 7, kind: 'cc', control: 'CC 7', connected: true }
async function open(page: Page, o: { devices?: string[]; links?: object[]; zoom?: string } = {}) {
  const midi: any = { devices: o.devices ?? ['nanoKONTROL2'], links: o.links ?? [], pickup: true, learn: '', hint: '', moved: '' }, posted: any[] = []
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any) => route.fulfill({ json: d })
    if (path === '/api/midi') {
      if (route.request().method() === 'POST') { const b = route.request().postDataJSON(); if (!b.open) posted.push(b); if ('learn' in b) midi.learn = b.learn; if ('links' in b) midi.links = b.links; if ('remove' in b) midi.links = midi.links.filter((l: any) => l.target !== b.remove) }
      return json(midi)
    }
    if (route.request().method() === 'POST') return json({})
    if (path === '/api/app-mixer') return json({ available: true, accessibility: true, apps: ['Firefox', 'Spotify', 'Zoom', 'Games', 'Mail', 'Music', 'Radio', 'Notes'].map((name, i) => ({ id: i + 1, pid: 100 + i, name, bundleId: `app.${name}`, icon: '', level: .3, gain: 1, inUse: true, transport: 'full' })) })
    if (path === '/api/browser/tabs') return json({ browsers: [] })
    if (path === '/api/eq' || path === '/api/eq/in') return json({ global: [{ enabled: true, type: 0, frequency: 900, gainDb: -4, q: 1 }], channels: [[], []], numChannels: 2, bypass: false })
    if (path === '/api/routing') return json({ master: 1, inputs: strips(4), outputs: strips(2), numInputs: 4, numOutputs: 2, matrix: [[true, false], [false, true], [false, false], [false, false]] })
    return json({})
  })
  if (o.zoom) await page.addInitScript((z) => localStorage.setItem('vsc.zoom', z), o.zoom)
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  return { midi, posted }
}
const view = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true }).click()
const bar = (page: Page) => page.getByRole('region', { name: 'Assign faders' })
const start = async (page: Page) => { await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Assign faders' }).click(); await expect(bar(page)).toBeVisible() }
const faders = (page: Page) => page.evaluate(() => [...document.querySelectorAll('main input[type=range], main .routing [role=slider]')].map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y + scrollY, r.width, r.height].map(Math.round) }))

for (const [width, zoom] of [[1280, 100], [1280, 150], [800, 100], [420, 100]] as const) test(`assigning moves nothing and hides no fader, at ${width} and ${zoom} %`, async ({ page }) => {
  await page.setViewportSize({ width, height: 640 }); await open(page)
  for (let z = 100; z < zoom; z += 0) { await page.getByRole('group', { name: 'Size of the view' }).getByRole('button', { name: 'Larger' }).click(); z = parseInt((await page.getByRole('group', { name: 'Size of the view' }).textContent())!.replace(/\D/g, '')) }
  const before: Record<string, number[][]> = {}
  for (const v of ['EQ', 'Routing', 'Apps']) { await view(page, v); await expect.poll(async () => (await faders(page)).length, v).toBeGreaterThan(0); before[v] = await faders(page) }
  await start(page)
  const box = (await bar(page).boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width); expect(box.y + box.height).toBeLessThanOrEqual(640)
  expect(await bar(page).evaluate((e) => [...e.querySelectorAll('button, p')].every((c) => c.scrollWidth <= c.clientWidth + 1))).toBe(true)          // no text is cut off
  for (const v of ['EQ', 'Routing', 'Apps']) {
    await view(page, v); await expect.poll(() => faders(page), v).toEqual(before[v])
    const last = page.locator('main .midi').last(); await last.scrollIntoViewIfNeeded(); await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight))
    const b = (await last.boundingBox())!; expect(b.y + b.height, v).toBeLessThanOrEqual((await bar(page).boundingBox())!.y + 1)
  }
})

test('what is assigned is said in words and never in blue', async ({ page }) => {
  const { posted, midi } = await open(page, { links: [LINK, { ...LINK, target: 'out:in:1', label: 'Right', control: 'CC 8', number: 8, connected: false }] })
  await start(page); await view(page, 'Routing')
  await expect(page.getByRole('button', { name: 'Assign Master, now CC 7' })).toHaveText('CC 7')
  await expect(page.getByTitle('CC 8, nanoKONTROL2, not connected')).toHaveCount(1)
  await page.getByRole('button', { name: 'Assign Master, now CC 7' }).click(); expect(posted).toEqual([{ learn: 'out:master', label: 'Master' }])
  expect(await page.evaluate(() => [...document.querySelectorAll('.midi, .midi-bar button')].map((e) => getComputedStyle(e)).filter((c) => [c.backgroundColor, c.borderColor, c.color].includes('rgb(124, 196, 255)')).length)).toBe(0)
  midi.learn = ''; await page.getByRole('button', { name: 'Assign Master, now CC 7' }).focus(); await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
  await expect(bar(page)).toHaveCount(0); await expect(page.locator('.midi')).toHaveCount(0)
})

test('without a device it says so, and an engine that knows no MIDI is no problem', async ({ page }) => {
  await open(page, { devices: [] }); await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByText('No MIDI device is connected.', { exact: true })).toBeVisible(); await expect(page.getByRole('list', { name: 'Assigned faders' })).toHaveCount(0)
  await page.route('**/api/midi', (r) => r.fulfill({ status: 404, json: {} })); await page.reload(); await view(page, 'Routing')
  await expect(page.getByRole('slider', { name: 'Master volume' })).toBeVisible(); await expect(page.locator('.midi, .midi-at, .midi-in')).toHaveCount(0)
})
