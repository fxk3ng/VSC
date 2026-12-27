import { test, expect, type Page } from '@playwright/test'

// Mock the engine, tracking the server-side bypass flag so GET /api/eq reflects
// it and POST /api/eq/bypass round-trips like the real ControlServer.
async function mockApi(page: Page, state: { bypass: boolean }, posted: unknown[]) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/eq/bypass' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      posted.push(body)
      state.bypass = !!body.on
      return route.fulfill({ json: { bypass: state.bypass } })
    }
    if (route.request().method() === 'POST') return route.fulfill({ json: {} })
    if (path === '/api/eq')
      return route.fulfill({ json: { global: [{ enabled: true, type: 0, frequency: 1000, gainDb: 3, q: 1 }], channels: [[], []], numChannels: 2, bypass: state.bypass } })
    if (path === '/api/output-devices') return route.fulfill({ json: { devices: [], current: '' } })
    if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
    if (path === '/api/routing') return route.fulfill({ json: {} })
    if (path === '/api/spectrum')
      return route.fulfill({ json: { in: [], outMono: [], outL: [], outR: [] } })
    if (path === '/api/meters') return route.fulfill({ json: { inputs: [], outputs: [] } })
    return route.fulfill({ json: {} })
  })
}

const sw = (page: Page) => page.getByRole('switch', { name: 'Headphones on' })

test.describe('the switch of a correction (A/B)', () => {
  test('it says what it is, and posts the new state', async ({ page }) => {
    const posted: any[] = []
    const state = { bypass: false }
    await mockApi(page, state, posted)
    await page.goto('/')

    await expect(sw(page)).toBeChecked()
    await sw(page).click()
    await expect(sw(page)).not.toBeChecked()
    await expect(page.locator('.card .switch')).toHaveText('Off')
    await expect(page.getByText('Off: the sound passes unchanged')).toBeVisible()      // said in the plot, too
    await expect.poll(() => posted.at(-1)?.on).toBe(true)

    await sw(page).click()
    await expect(sw(page)).toBeChecked()
    await expect.poll(() => posted.at(-1)?.on).toBe(false)
  })

  test('the "B" shortcut toggles bypass (but not while typing)', async ({ page }) => {
    const posted: any[] = []
    const state = { bypass: false }
    await mockApi(page, state, posted)
    await page.goto('/')

    // Typing "b" in a field must not toggle.
    await page.getByRole('button', { name: 'Save as preset' }).click()
    await page.getByLabel('Preset name').fill('bass boost')
    expect(posted).toHaveLength(0)
    await expect(sw(page)).toBeChecked()

    // Move focus off the field, then press B on the page → toggles.
    await page.getByRole('heading', { name: 'VSC' }).click()
    await page.keyboard.press('b')
    await expect(sw(page)).not.toBeChecked()
    await expect.poll(() => posted.at(-1)?.on).toBe(true)
  })

  test('bypass state is restored from the server on load', async ({ page }) => {
    const posted: any[] = []
    const state = { bypass: true } // engine already bypassed
    await mockApi(page, state, posted)
    await page.goto('/')
    await expect(sw(page)).not.toBeChecked()
    expect(posted).toHaveLength(0) // reflected, not re-posted
  })
})
