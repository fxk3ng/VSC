import { test, expect, type Page } from '@playwright/test'

const band = (freq: number) => ({
  enabled: true, type: 0, frequency: freq, gainDb: 0, q: 1,
  lfoOn: false, lfoRateHz: 1, lfoDepth: 0.5, lfoShape: 0,
})

// Output and input EQ come from distinct endpoints; capture posts per side.
async function mockApi(page: Page, postedOut: any[], postedIn: any[]) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    const method = route.request().method()
    if (method === 'POST') {
      if (path === '/api/eq') postedOut.push(route.request().postDataJSON())
      if (path === '/api/eq/in') postedIn.push(route.request().postDataJSON())
      return route.fulfill({ json: {} })
    }
    if (path === '/api/eq')
      return route.fulfill({ json: { global: [band(1000)], channels: [[], []], numChannels: 2, bypass: false } })
    if (path === '/api/eq/in')
      return route.fulfill({ json: { global: [band(500)], channels: [], numChannels: 1, bypass: false } })
    if (path === '/api/output-devices') return route.fulfill({ json: { devices: [], current: '' } })
    if (path === '/api/input-devices')
      return route.fulfill({ json: { devices: [{ name: 'Mic', uid: 'mic1', inputChannels: 1 }], current: '', active: false } })
    if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
    if (path.startsWith('/api/routing')) return route.fulfill({ json: {} })
    if (path.startsWith('/api/meters')) return route.fulfill({ json: { inputs: [], outputs: [] } })
    if (path === '/api/spectrum') return route.fulfill({ json: { in: [], outMono: [], outL: [], outR: [] } })
    return route.fulfill({ json: {} })
  })
}

const firstFreq = (page: Page) =>
  page.getByLabel('Band 1 frequency in Hz')
const sideBtn = (page: Page, name: RegExp) => page.getByRole('navigation').getByRole('button', { name })

test.describe('the microphone has a view of its own', () => {
  test('switching side swaps the rack and routes edits to the right endpoint', async ({ page }) => {
    const postedOut: any[] = [], postedIn: any[] = []
    await mockApi(page, postedOut, postedIn)
    await page.goto('/')

    // Output side (default) shows the output rack (band at 1000 Hz).
    await expect(firstFreq(page)).toHaveValue('1000')

    // Switch to the input side → shows the input rack (band at 500 Hz).
    await sideBtn(page, /^Microphone$/).click()
    await expect(page.getByText('No microphone is selected')).toBeVisible()
    await page.getByRole('button', { name: /^Microphone EQ/ }).click()
    await expect(firstFreq(page)).toHaveValue('500')

    // Editing on the input side posts to /api/eq/in, NOT /api/eq.
    await firstFreq(page).fill('550')
    await expect.poll(() => postedIn.at(-1)?.global?.[0]?.frequency).toBe(550)
    expect(postedOut).toHaveLength(0)

    // Back to output side → the output rack is unchanged (still 1000).
    await sideBtn(page, /^EQ$/).click()
    await expect(firstFreq(page)).toHaveValue('1000')
  })

  test('input tabs are the mic channels (not VSC destinations)', async ({ page }) => {
    await mockApi(page, [], [])
    await page.goto('/')
    await sideBtn(page, /^Microphone$/).click()
    await page.getByRole('button', { name: /^Microphone EQ/ }).click()
    // A mono mic (numChannels: 1) → all channels + Channel 1 only; no VSC 1..8, no Channel 2.
    await expect(page.getByRole('button', { name: /^Channel 1/ })).toHaveCount(1)
    await expect(page.getByRole('button', { name: /^Channel 2/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^VSC \d/ })).toHaveCount(0)
  })

  test('hearing the microphone is off, says why a wire is silent, and has to be chosen', async ({ page }) => {
    let on = false
    const posted: any[] = []
    await mockApi(page, [], [])
    const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
    await page.route('**/api/routing/in', (r) => r.fulfill({ json: { master: 1, inputs: strips(1), outputs: strips(8), numInputs: 1, numOutputs: 8, matrix: [[true, true, true, false, false, false, false, false]] } }))
    await page.route('**/api/input-devices', (r) => r.fulfill({ json: { devices: [{ name: 'Mic', uid: 'mic1', inputChannels: 1 }], current: 'mic1', active: true } }))
    await page.route('**/api/feedback', (r) => r.fulfill({ json: { enabled: false, active: false, frequency: 0, reductionDb: 0 } }))
    await page.route('**/api/mic-monitor', (r) => {
      if (r.request().method() === 'POST') { on = r.request().postDataJSON().on; posted.push(on) }
      return r.fulfill({ json: { on, blocked: [!on, !on, false, false, false, false, false, false] } })
    })
    await page.goto('/')
    await sideBtn(page, /^Microphone$/).click()
    const chain = page.getByRole('list', { name: 'Signal chain of the microphone' })
    await expect(chain.getByRole('listitem')).toContainText(['MicrophoneMic', 'Microphone EQ1 filter set by hand', 'PluginNo plugin', 'Recording channelsVSC channels 1, 2, 3'])
    await chain.getByRole('button', { name: /^Recording channels/ }).click()
    const box = page.getByLabel('Hear the microphone in the output')
    await expect(box).not.toBeChecked()
    await expect(page.getByText('Dotted lines are silent')).toBeVisible()
    await expect(page.locator('[data-wire="0-0"]')).toHaveAttribute('stroke-dasharray', /./)
    await expect(page.locator('[data-wire="0-2"]')).not.toHaveAttribute('stroke-dasharray', /./)
    await box.click()
    await expect.poll(() => posted).toEqual([true])
    await expect(page.getByText('Use headphones')).toBeVisible()
    await expect(page.getByText('Howling protection is off')).toBeVisible()
    await expect(page.locator('[data-wire="0-0"]')).not.toHaveAttribute('stroke-dasharray', /./)
  })
})
