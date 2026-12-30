import fs from 'node:fs'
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

test('on Linux the guide has no steps of macOS, and one button makes VSC the output', async ({ page }) => {
  let selected = false
  const sent: string[] = []
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') { sent.push(`${path} ${route.request().postData()}`); if (path === '/api/setup/output') selected = true; return route.fulfill({ json: { ok: true } }) }
    return route.fulfill({ json: ({ '/api/eq': { global: [], channels: [[], []], numChannels: 2 }, '/api/setup': { device: 'VSC 16ch', microphone: 'granted', selected, status: '' },
      '/api/settings': { remote: false, local: true, urls: [], version: '1.5.0', platform: 'linux' } } as Record<string, object>)[path] ?? {} })
  })
  await page.goto('/?window')
  const guide = page.getByRole('region', { name: 'Setup guide' })
  await expect(guide.getByRole('listitem')).toHaveCount(3)
  await expect(guide).not.toContainText(/Mac|microphone|Privacy/)
  await guide.getByRole('button', { name: 'Use VSC as the output' }).click()
  await expect(guide).toHaveCount(0, { timeout: 5000 })
  expect(sent).toContain('/api/setup/output {}')

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('region', { name: 'Settings' })
  await expect(settings).not.toContainText(/\bMac\b|Dock|⌘/)
  await settings.getByRole('button', { name: 'Quit VSC' }).click()
  expect(sent.some((s) => s.startsWith('/api/window'))).toBe(false)                    // asks first
  await page.keyboard.press('Control+q')
  await expect.poll(() => sent.filter((s) => s === '/api/window {"do":"quit"}').length).toBe(1)
})

test('on a Mac nothing quits VSC from the page', async ({ page }) => {
  const sent: string[] = []
  await page.route('**/api/**', (route) => { if (route.request().method() === 'POST') sent.push(new URL(route.request().url()).pathname); return route.fulfill({ json: {} }) })
  await page.goto('/?window')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Quit VSC' })).toHaveCount(0)
  await page.keyboard.press('Control+q')
  await page.waitForTimeout(200)
  expect(sent).not.toContain('/api/window')
})

// The same file is read with another decoder in android/app/src/test, CodeTest.kt.
const [LINK, ...CODE] = fs.readFileSync(new URL('./pairing-code.txt', import.meta.url), 'utf8').trim().split('\n')
test('another device is paired with a code, which is shown on the computer only', async ({ page }) => {
  let local = true
  await page.route('**/api/**', (route) => route.fulfill({ json: ({ '/api/eq': { global: [], channels: [[], []], numChannels: 2 }, '/api/settings': { remote: true, local, urls: local ? [LINK, LINK.replace('192.0.2.10', 'studio.local')] : [], platform: 'mac' } } as Record<string, object>)[new URL(route.request().url()).pathname] ?? {} }))
  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const settings = page.getByRole('region', { name: 'Settings' }), code = settings.getByRole('img', { name: 'Pairing code' })
  await expect(settings.locator('code')).toHaveText([LINK, LINK.replace('192.0.2.10', 'studio.local')])
  const drawn = await code.locator('path').getAttribute('d'), rows = CODE.map(() => Array(CODE.length).fill('0'))
  for (const [, x, y, n] of drawn!.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) rows[+y - 4].fill('1', +x - 4, +x - 4 + +n)
  expect(rows.map((r) => r.join(''))).toEqual(CODE)
  await expect(code).toHaveAttribute('viewBox', `0 0 ${CODE.length + 8} ${CODE.length + 8}`)              // with a white edge
  local = false
  await page.reload(); await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(settings).toContainText('This device is paired with the Mac'); await expect(code).toHaveCount(0)
})
