import { test, expect } from '@playwright/test'

test('the setup guide leads through a first start and stays away afterwards', async ({ page }) => {
  let setup = { device: '', microphone: 'undecided', selected: false, status: '' }
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/setup') return route.fulfill({ json: setup })
    if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2 } })
    return route.fulfill({ json: {} })
  })
  await page.goto('/')
  const guide = page.getByRole('region', { name: 'Setup guide' })
  await expect(guide).toContainText('install BlackHole 16ch')
  await expect(guide).toContainText('click Allow')
  setup = { ...setup, device: 'BlackHole 16ch', microphone: 'denied' }
  await expect(guide.getByRole('link', { name: 'Open Microphone settings' })).toBeVisible({ timeout: 4000 })
  await expect(guide).toContainText('choose BlackHole 16ch as the output')
  setup = { ...setup, microphone: 'granted', selected: true }
  await expect(guide).toHaveCount(0, { timeout: 4000 })

  // Using the speakers directly for a while is fine; a missing driver is not.
  setup.selected = false
  await page.reload()
  await page.waitForTimeout(400)
  await expect(guide).toHaveCount(0)
  setup.device = ''
  await expect(guide).toBeVisible({ timeout: 4000 })
})

test('the source code and the support page are in Settings, and open outside of VSC', async ({ page }) => {
  await page.route('**/api/**', (route) => route.fulfill({ json: ({ '/api/eq': { global: [], channels: [[], []], numChannels: 2 }, '/api/setup': { device: 'VSC 16ch', microphone: 'granted', selected: true, status: '' }, '/api/audio-settings': { sampleRate: 48000, bufferSize: 256, sampleRates: [48000], bufferSizes: [256] }, '/api/settings': { remote: false, local: true, urls: [], version: '1.0.0' } } as any)[new URL(route.request().url()).pathname] ?? {} }))
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  for (const [name, url] of [['Support VSC on Ko-fi', 'https://ko-fi.com/fxk3ng'], ['Source code', 'https://github.com/fxk3ng/VSC']]) {
    const link = page.getByRole('link', { name })
    await expect(link).toHaveAttribute('href', url); await expect(link).toHaveAttribute('target', '_blank')
  }
})
