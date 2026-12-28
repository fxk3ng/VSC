import { test, expect, type Page } from '@playwright/test'

// The tour goes through the real page: what it lights up works, and what was tried is gone afterwards.

const BAND = { enabled: true, type: 0, frequency: 1000, gainDb: 3, q: 1 }
const KEPT = { device: 'a', deviceName: 'Desk', channel: 0, label: '' }
const routing = { master: 1, numInputs: 2, numOutputs: 2, inputs: [{ gain: 1, phase: false }, { gain: 1, phase: false }], outputs: [{ gain: 1, phase: false }, { gain: 1, phase: false }], matrix: [[true, false], [false, true]] }
async function open(page: Page, { now = 'headphones', bands = [BAND], done = true } = {}) {
  const posted: { path: string; body: any }[] = [], monitor = { mono: false, dim: false, mute: false }
  const answers: Record<string, any> = {
    '/api/eq': { global: bands, channels: [[], []], numChannels: 2 }, '/api/eq/in': { global: [], channels: [[]], numChannels: 1 }, '/api/routing': routing, '/api/routing/in': routing,
    '/api/output-profile': { device: 'a', preset: '', listening: { now, headphones: KEPT, loudspeakers: KEPT, multichannel: KEPT } },
    '/api/output-devices': { devices: [{ uid: 'a', name: 'Desk', channels: 2 }], current: 'a' }, '/api/input-devices': { devices: [], current: '' }, '/api/presets': { presets: [] },
    '/api/setup': { device: 'VSC 16ch', microphone: 'granted', selected: true, status: '' }, '/api/measurements': { items: [], curves: [], rooms: {} },
    '/api/app-mixer': { available: true, accessibility: true, apps: [{ id: 1, pid: 1, name: 'Music', bundleId: 'x', icon: '', level: 0, gain: 1, transport: 'none' }] },
  }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON(); posted.push({ path, body })
      return route.fulfill({ json: path === '/api/monitor' ? Object.assign(monitor, body) : path === '/api/eq/bypass' ? { bypass: body.on } : {} })
    }
    return route.fulfill({ json: path === '/api/monitor' ? monitor : answers[path] ?? {} })
  })
  if (done) await page.addInitScript(() => localStorage.setItem('vsc.setup', 'done'))
  await page.goto('/')
  return { to: (path: string) => posted.filter((p) => p.path === path).map((p) => p.body) }
}
const tour = (page: Page) => page.getByRole('dialog', { name: 'Tour' })
const next = (page: Page) => tour(page).getByRole('button', { name: 'Next' })
const start = (page: Page) => page.getByRole('button', { name: 'Show me around' }).click()
const title = (page: Page) => tour(page).getByRole('heading')
const until = async (page: Page, name: string) => { for (let i = 0; i < 12 && await title(page).textContent() !== name; i++) await next(page).click(); await expect(title(page)).toHaveText(name) }

test('it is offered once, and can be started again from the settings', async ({ page }) => {
  await open(page)
  await page.getByRole('button', { name: 'No, thanks' }).click()
  await expect(page.getByText('New here?')).toHaveCount(0)
  await page.reload(); await expect(page.locator('.plot')).toBeVisible(); await page.waitForTimeout(300)
  await expect(page.getByText('New here?')).toHaveCount(0)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Tour', exact: true }).click()
  await expect(tour(page)).toBeVisible(); await expect(page.getByRole('region', { name: 'Settings' })).toHaveCount(0)
})

for (const [now, titles] of [['headphones', ['The way of your sound', 'Headphones or loudspeakers', 'Made for your headphones', 'Or shape it by ear', 'Before and after', 'A volume for every app', 'Your voice, too', 'Always at hand', 'Everything else']],
  ['loudspeakers', ['The way of your sound', 'Headphones or loudspeakers', 'Made for your loudspeakers', 'Or shape it by ear', 'Before and after', 'A volume for every app', 'Where each channel goes', 'Let VSC listen to your room', 'Your voice, too', 'Always at hand', 'Everything else']]] as const)
  for (const [width, height, zoom] of [[1280, 720, 100], [440, 700, 100], [1280, 720, 175]]) test(`${now}, ${width} px at ${zoom} %: every part is there, and the card does not hide it`, async ({ page }) => {
    await page.setViewportSize({ width, height }); await page.addInitScript((z) => localStorage.setItem('vsc.zoom', String(z)), zoom)
    await open(page, { now }); await start(page)
    for (const [i, name] of titles.entries()) {
      await expect(title(page)).toHaveText(name); await expect(tour(page)).toContainText(`${i + 1} of ${titles.length}`)
      await page.waitForTimeout(400)
      const card = (await tour(page).boundingBox())!, ring = (await page.locator('.ring').boundingBox())!
      expect(card.x).toBeGreaterThanOrEqual(0); expect(card.y).toBeGreaterThanOrEqual(0)
      expect(card.x + card.width).toBeLessThanOrEqual(width + 1); expect(card.y + card.height).toBeLessThanOrEqual(height + 1)
      expect(ring.width).toBeGreaterThan(40); expect(ring.height).toBeGreaterThan(30); expect(ring.y + ring.height).toBeLessThanOrEqual(height + 1)
      const over = Math.min(card.x + card.width, ring.x + ring.width) - Math.max(card.x, ring.x), under = Math.min(card.y + card.height, ring.y + ring.height) - Math.max(card.y, ring.y)
      expect(Math.min(over, under), `${name}: the card covers its part`).toBeLessThanOrEqual(1)
      if (i < titles.length - 1) await next(page).click()
    }
    await tour(page).getByRole('button', { name: 'Done' }).click()
    await expect(tour(page)).toHaveCount(0)
  })

test('what is lit works, the rest waits', async ({ page }) => {
  const m = await open(page); await start(page)
  await expect(tour(page)).toContainText('Try it: Open another card.')
  await page.waitForTimeout(400)
  await page.mouse.click(...await page.getByRole('button', { name: 'Mute' }).boundingBox().then((b) => [b!.x + 5, b!.y + 5] as const))
  await page.locator('.card', { hasText: 'Output' }).getByRole('button').click()
  await expect(tour(page)).toContainText('That is how you get to every part of it.')
  expect(m.to('/api/monitor')).toEqual([])

  await until(page, 'Or shape it by ear'); await page.waitForTimeout(400)
  const p = (await page.locator('.plot').getByRole('slider', { name: /^Band 1/ }).boundingBox())!
  await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2); await page.mouse.down(); await page.mouse.move(p.x + 40, p.y - 30, { steps: 4 }); await page.mouse.up()
  await expect(tour(page)).toContainText('You can take back every change.')
  await expect.poll(() => m.to('/api/eq').at(-1)?.global[0].gainDb).not.toBe(3)
  await tour(page).getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => m.to('/api/eq').at(-1)?.global[0].gainDb).toBe(3)
})

test('what was tried goes back by itself, and so does the view', async ({ page }) => {
  const m = await open(page)
  await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Apps' }).click()
  await start(page)
  await until(page, 'Before and after')
  await page.getByRole('switch', { name: 'Headphones on' }).click({ position: { x: 5, y: 5 } })
  await expect(tour(page)).toContainText('It goes back by itself.')
  await expect.poll(() => m.to('/api/eq/bypass')).toEqual([{ on: true }])
  await until(page, 'Always at hand')
  expect(m.to('/api/eq/bypass')).toEqual([{ on: true }, { on: false }])
  await page.getByRole('button', { name: 'Dim' }).click()
  await expect(tour(page)).toContainText('It goes back by itself.')
  await tour(page).getByRole('button', { name: 'End tour' }).click()
  await expect.poll(() => m.to('/api/monitor')).toEqual([{ dim: true }, { dim: false }])
  await expect(page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Apps' })).toHaveAttribute('aria-current', 'page')
})

test('with the keyboard', async ({ page }) => {
  await open(page); await start(page)
  await expect(next(page)).toBeFocused(); await page.keyboard.press('Enter')
  await expect(title(page)).toHaveText('Headphones or loudspeakers'); await expect(next(page)).toBeFocused()
  await page.keyboard.press('ArrowRight'); await expect(title(page)).toHaveText('Made for your headphones')
  await page.keyboard.press('ArrowLeft'); await expect(title(page)).toHaveText('Headphones or loudspeakers')
  await page.keyboard.press('Escape'); await expect(tour(page)).toHaveCount(0)
})

test('it ends where the search for the own headphones begins', async ({ page }) => {
  await open(page, { bands: [] }); await start(page); await until(page, 'Everything else')
  await tour(page).getByRole('button', { name: 'Find my headphones' }).click()
  await expect(page.getByPlaceholder('Search your headphones')).toBeVisible(); await expect(tour(page)).toHaveCount(0)
})

test('in a narrow window the tabs of a browser do not cover each other', async ({ page }) => {
  await page.setViewportSize({ width: 520, height: 900 })
  await open(page)
  await page.route('**/api/browser/tabs', (r) => r.fulfill({ json: { browsers: [{ browser: 'firefox', current: true, roles: true, tabs: [1, 2, 3].map((id) => ({ id, title: `Page ${id}`, url: '', icon: '', audible: true, muted: false, playing: true, volume: 1 })) }] } }))
  await page.route('**/api/app-mixer', (r) => r.fulfill({ json: { available: true, accessibility: true, apps: [{ id: 1, pid: 1, name: 'Firefox', bundleId: 'org.mozilla.firefox', icon: '', level: 0, gain: 1, transport: 'extension' }] } }))
  await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Apps' }).click()
  await expect(page.locator('.app.sub')).toHaveCount(3)
  const rows = await page.locator('.app').evaluateAll((l) => l.map((x) => { const r = x.getBoundingClientRect(), kids = [...x.children].map((c) => c.getBoundingClientRect().bottom); return { top: r.top, bottom: Math.max(r.bottom, ...kids) } }))
  for (let i = 1; i < rows.length; i++) expect(rows[i].top).toBeGreaterThanOrEqual(rows[i - 1].bottom - 1)
})
