import { test, expect, type Page } from '@playwright/test'

// Mock the engine so the AutoEq search can be exercised without a live
// VSCEngine. The catalog itself is served as a static asset (public/) by the
// dev server — only /api is intercepted. Captures POST /api/eq bodies.
async function mockApi(page: Page, posted: unknown[]) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') {
      if (path === '/api/eq') posted.push(route.request().postDataJSON())
      return route.fulfill({ json: {} })
    }
    if (path === '/api/eq')
      return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2 } })
    if (path === '/api/output-devices') return route.fulfill({ json: { devices: [], current: '' } })
    if (path === '/api/presets') return route.fulfill({ json: { presets: [] } })
    if (path === '/api/routing') return route.fulfill({ json: {} })
    if (path === '/api/spectrum')
      return route.fulfill({ json: { in: [], outMono: [], outL: [], outR: [] } })
    if (path === '/api/meters') return route.fulfill({ json: { inputs: [], outputs: [] } })
    return route.fulfill({ json: {} })
  })
}

const hpOptions = (page: Page) => page.getByRole('list', { name: 'Headphones' }).getByRole('button')
const hp = (page: Page, name: RegExp) => hpOptions(page).filter({ hasText: name })
const search = (page: Page) => page.getByPlaceholder('Search your headphones')
const view = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true })
const tab = (page: Page, name: string) => page.getByRole('tab', { name })
const open = async (page: Page) => { await page.goto('/'); await tab(page, 'Database').click() }

test.describe('AutoEq headphone catalog', () => {
  test('the list is search-driven: no models until you type', async ({ page }) => {
    await mockApi(page, [])
    await open(page)
    await expect(page.getByText(/\d{4,} corrections/)).toBeVisible()   // a large catalog (waits for load)
    await expect(hpOptions(page)).toHaveCount(0)
  })

  test('searching reveals matches and applies token filtering', async ({ page }) => {
    await mockApi(page, [])
    await open(page)
    await search(page).fill('sennheiser hd 650')
    await expect(hpOptions(page)).not.toHaveCount(0)   // waits for catalog + filter
    expect(await hpOptions(page).count()).toBeLessThan(40)
    await expect(hp(page, /Sennheiser HD 650 · oratory1990/)).not.toHaveCount(0)
  })

  test('AirPods Pro is found across community sources (the oratory1990 gap)', async ({ page }) => {
    await mockApi(page, [])
    await open(page)
    await search(page).fill('airpods pro')
    await expect(hpOptions(page)).not.toHaveCount(0)
    const broad = await hpOptions(page).count()
    // Distinct measurement sources are all present and labeled.
    for (const source of [/AirPods Pro · crinacle/, /AirPods Pro · Rtings/, /AirPods Pro · Super Review/])
      await expect(hp(page, source)).not.toHaveCount(0)
    // Cross-field token search narrows to a single source.
    await search(page).fill('airpods pro crinacle')
    await expect(hpOptions(page)).not.toHaveCount(0)
    expect(await hpOptions(page).count()).toBeLessThanOrEqual(broad)
    for (const label of await hpOptions(page).allTextContents())
      expect(label.toLowerCase()).toContain('crinacle')
  })

  test('loading a headphone applies its filter chain to all channels', async ({ page }) => {
    const posted: any[] = []
    await mockApi(page, posted)
    await open(page)
    await search(page).fill('sennheiser hd 650')
    await hpOptions(page).getByText('Sennheiser HD 650 · oratory1990', { exact: true }).click()

    await expect(page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name: /^Headphones/ })).toContainText('Sennheiser HD 650 · oratory1990')
    await expect(page.getByRole('list', { name: 'Headphones' })).toContainText('In use')
    await tab(page, 'Edit by hand').click()
    await expect(page.getByRole('button', { name: /All channels/ })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('region', { name: /^Band \d+$/ })).toHaveCount(10)

    await expect.poll(() => posted.at(-1)?.global?.length ?? 0).toBe(10)
    const g = posted.at(-1).global
    expect(g[0]).toMatchObject({ type: 1, frequency: 105, gainDb: 6.4, q: 0.7, enabled: true, lfoOn: false })
    expect(g.some((b: any) => b.type === 0 && b.frequency === 8800 && b.gainDb === 5.1)).toBe(true)
    expect(g.some((b: any) => b.type === 2 && b.frequency === 10000)).toBe(true)
    expect(posted.at(-1).trimDb).toBeLessThan(0)      // the profile's preamp keeps the boosts from clipping
  })

  test('own presets: saved under a name, loaded with one click, changed, replaced, deleted only after asking', async ({ page }) => {
    const calls: any[] = []
    let presets = ['Bass', 'Flat'], inUse = ''
    await mockApi(page, calls)
    // The page asks every 1.5 s what is in use, and like the engine this has to know it.
    await page.route('**/api/output-profile', (r) => r.fulfill({ json: { preset: inUse } }))
    await page.route('**/api/eq', (r) => { if (r.request().method() === 'POST') inUse = r.request().postDataJSON().label ?? inUse; return r.fallback() })
    await page.route('**/api/presets**', (r) => r.fulfill({ json: { presets } }))
    await page.route('**/api/presets/*', (r) => {
      const what = r.request().url().split('/').pop(), body = r.request().postDataJSON()
      calls.push({ what, ...body })
      if (what === 'delete') presets = presets.filter((p) => p !== body.name)
      if (what === 'load') inUse = body.name
      if (what === 'save') presets = [...new Set([...presets, body.name])].sort()
      return r.fulfill({ json: { presets, eq: { global: [{ enabled: true, type: 0, frequency: 700, gainDb: 2, q: 1 }], channels: [[], []], numChannels: 2 } } })
    })
    await page.goto('/')
    const chain = page.getByRole('list', { name: 'Signal chain' }), list = page.getByRole('list', { name: 'Your presets' })
    await expect(page.getByRole('button', { name: 'Save as preset' })).toBeDisabled()               // nothing to save yet
    await tab(page, 'Your presets').click()
    await expect(page.getByRole('button', { name: /^Delete preset/ })).toHaveCount(2)
    const del = page.getByRole('button', { name: /^Delete preset Bass/ })
    await del.click()
    expect(calls).toEqual([])
    await del.click()
    await expect.poll(() => calls).toEqual([{ what: 'delete', name: 'Bass' }])
    await expect(list.getByRole('button', { name: 'Bass', exact: true })).toHaveCount(0)

    await list.getByRole('button', { name: 'Flat', exact: true }).click()
    await expect.poll(() => calls.at(-1)).toEqual({ what: 'load', name: 'Flat', only: 'eq' })        // not the routing, nor the microphone
    await expect(chain).toContainText('Flat'); await expect(list).toContainText('In use')

    // Changed by hand it keeps its name, and says so.
    await tab(page, 'Edit by hand').click()
    await page.getByLabel('Band 1 gain in dB').fill('4')
    await expect(chain).toContainText('Flatchanged')
    await expect.poll(() => calls.at(-1)?.label).toBe('Flat · changed')
    // Saving says which one is replaced.
    await page.getByRole('button', { name: 'Save as preset' }).click()
    const box = page.getByRole('dialog', { name: 'Save as preset' })
    await expect(box.getByLabel('Preset name')).toHaveValue('Flat'); await expect(box).toContainText('“Flat” exists and will be replaced')
    await page.waitForTimeout(2000)                                                                  // it must still be there after the page has asked
    await box.getByRole('button', { name: 'Replace' }).click()
    await expect(box).toHaveCount(0); await expect(page.getByRole('status').filter({ hasText: 'Saved as Flat' })).toHaveCount(1)
    await expect(chain).not.toContainText('changed')
    await page.getByRole('button', { name: /Save/ }).click(); await box.getByLabel('Preset name').fill('Late: night')
    await box.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => calls.filter((c) => c.what === 'save').map((c) => c.name)).toEqual(['Flat', 'Late night'])
    await expect(chain).toContainText('Late night')

    // All of it, if asked for.
    await tab(page, 'Your presets').click()
    await page.getByLabel('Also load the routing and the microphone EQ saved with it').check()
    await list.getByRole('button', { name: 'Flat', exact: true }).click()
    await expect.poll(() => calls.at(-1)).toEqual({ what: 'load', name: 'Flat' })
  })
})
