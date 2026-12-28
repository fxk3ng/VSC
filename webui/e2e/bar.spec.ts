import { test, expect } from '@playwright/test'

// The bar at the top: one line in the window of the app, and always at hand.
const KEPT = { device: 'a', deviceName: 'Studio interface', channel: 0, label: '' }
for (const [now, width, zoom, lines] of [['headphones', 1100, 100, 1], ['multichannel', 1100, 100, 1], ['multichannel', 1440, 100, 1], ['multichannel', 1500, 100, 1], ['multichannel', 1920, 125, 1], ['headphones', 560, 100, 2], ['multichannel', 560, 100, 2], ['multichannel', 1120, 200, 2]] as const)
  test(`${now}, ${width} px at ${zoom} %: ${lines === 1 ? 'one line' : 'two lines'}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 })
    await page.addInitScript((z) => localStorage.setItem('vsc.zoom', String(z)), zoom)
    await page.route('**/api/**', (r) => r.fulfill({ json: r.request().url().endsWith('/output-profile') ? { device: 'a', preset: '', listening: { now, headphones: KEPT, loudspeakers: KEPT, multichannel: KEPT } } : r.request().url().endsWith('/health') ? { ok: true, version: '1', sampleRate: 48000, device: 'Studio interface' } : {} }))
    await page.goto('/'); await expect(page.getByRole('navigation', { name: 'View' }).getByRole('button')).toHaveCount(now === 'headphones' ? 4 : 6)
    await page.waitForTimeout(200)
    const tops = await page.locator('.bar button').evaluateAll((l) => [...new Set(l.map((b) => { const r = b.getBoundingClientRect(); return Math.round((r.top + r.height / 2) / 12) }))])
    expect(tops.length).toBe(lines)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
    if (lines === 1) {                                     // stays when the page is scrolled
      await page.evaluate(() => { document.querySelector('main')!.style.minHeight = '3000px'; scrollTo(0, 900) })
      expect((await page.locator('.bar').boundingBox())!.y).toBe(0)
    }
  })
