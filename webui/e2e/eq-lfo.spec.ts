import { test, expect, type Page } from '@playwright/test'

// A ServerBand as the /api/eq endpoint returns it.
const band = (over: Record<string, unknown> = {}) => ({
  enabled: true, type: 4 /* peaking */, frequency: 1000, gainDb: 0, q: 1,
  lfoOn: false, lfoRateHz: 1, lfoDepth: 0.5, lfoShape: 0, ...over,
})

// Mock every engine endpoint the dashboard touches so the test needs no engine.
// Captures POST /api/eq bodies so we can assert what the UI sends.
async function mockApi(page: Page, posted: unknown[], bands = [band(), band({ frequency: 4000 })]) {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (route.request().method() === 'POST') {
      if (path === '/api/eq') posted.push(route.request().postDataJSON())
      return route.fulfill({ json: {} })
    }
    if (path === '/api/eq') loads.set(page, (loads.get(page) ?? 0) + 1)
    if (path === '/api/eq')
      return route.fulfill({ json: { global: bands, channels: [[], []], numChannels: 2 } })
    if (path === '/api/output-devices')
      return route.fulfill({ json: { devices: [], current: '' } })
    if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
    if (path === '/api/routing') return route.fulfill({ json: {} })
    if (path === '/api/spectrum')
      return route.fulfill({ json: { in: [], outMono: [], outL: [], outR: [] } })
    if (path === '/api/meters') return route.fulfill({ json: { inputs: [], outputs: [] } })
    return route.fulfill({ json: {} })
  })
}

const loads = new WeakMap<Page, number>()
const strip = (page: Page, n: number) => page.getByRole('region', { name: `Band ${n}`, exact: true })
const lfo = (page: Page, n: number) => strip(page, n).getByRole('button', { name: `Band ${n} LFO` })

test.describe('EQ band strips', () => {
  test('LFO settings are hidden until the LFO is on, and only for that band', async ({ page }) => {
    const posted: unknown[] = []
    await mockApi(page, posted)
    await page.goto('/')
    await expect(page.getByRole('region', { name: /^Band \d+$/ })).toHaveCount(2)
    await expect(strip(page, 1).getByRole('spinbutton')).toHaveCount(3)      // gain, frequency, Q

    await lfo(page, 1).click()
    await expect(strip(page, 1).getByRole('spinbutton')).toHaveCount(5)      // and rate, depth
    await expect(strip(page, 1).getByLabel('Band 1 LFO shape')).toBeVisible()
    // Band 2 is untouched.
    await expect(lfo(page, 2)).toHaveAttribute('aria-pressed', 'false')
    await expect(strip(page, 2).getByRole('spinbutton')).toHaveCount(3)
    await expect(strip(page, 2).locator('select')).toHaveCount(1)            // type only, no shape

    // The UI persisted both changes to the engine (POST is debounced).
    await expect.poll(() => posted.map((b: any) => b.global?.[0]?.lfoOn)).toContain(true)
    await lfo(page, 1).click()
    await expect(strip(page, 1).getByRole('spinbutton')).toHaveCount(3)
    await expect.poll(() => (posted.at(-1) as any).global?.[0]?.lfoOn).toBe(false)
  })

  test('a point in the plot is moved, narrowed and deleted by keyboard', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, posted, [band({ type: 0 }), band({ type: 0, frequency: 4000 })])
    await page.goto('/')
    await page.getByRole('slider', { name: 'Band 1, Peak' }).focus()
    await expect(strip(page, 1)).toHaveClass(/sel/)
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('+')
    await expect.poll(() => posted.at(-1)?.global?.[0]).toMatchObject({ gainDb: 0.5, frequency: 1059, q: 1.1 })
    await page.keyboard.press('Delete')
    await expect.poll(() => posted.at(-1)?.global?.map((b: any) => b.frequency)).toEqual([4000])
    await page.getByRole('button', { name: 'Undo' }).click()
    await expect.poll(() => posted.at(-1)?.global?.length).toBe(2)
  })

  test('dragging a point sets frequency and gain, a double-click adds a band', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, posted, [band({ type: 0 })])
    await page.goto('/')
    // The development build loads the EQ twice and then replaces the point.
    await expect.poll(() => loads.get(page)).toBe(2)
    await page.waitForLoadState('networkidle')
    const box = (await page.getByRole('slider', { name: 'Band 1, Peak' }).boundingBox())!
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 100, y - 60, { steps: 4 })
    await page.mouse.up()
    await expect.poll(() => posted.at(-1)?.global?.[0]?.frequency).toBeGreaterThan(1500)
    expect(posted.at(-1).global[0].gainDb).toBeGreaterThan(2)
    await page.mouse.dblclick(x - 200, y + 50)
    await expect.poll(() => posted.at(-1)?.global?.length).toBe(2)
  })
})
