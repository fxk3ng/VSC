import { test, expect, type Page } from '@playwright/test'
import { explain, ROOM } from '../src/placement'
import { infoFrom, TUNE } from '../src/library'

// How the page and the engine get along: nothing that was set gets lost, nothing fails
// silently, and what the engine says is what is shown.

type Json = Record<string, any>
const flat = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
const routing = () => ({ master: 1, numInputs: 2, numOutputs: 2, inputs: flat(2), outputs: flat(2), matrix: [[true, false], [false, true]] })
const BAND = { enabled: true, type: 0, frequency: 1000, gainDb: 3, q: 1 }

async function mock(page: Page, answers: Record<string, Json | ((body: any) => Json | null)> = {}) {
  const posted: { path: string; body: any }[] = [], state = { down: false }
  const known: Record<string, any> = {
    '/api/eq': { global: [BAND], channels: [[], []], numChannels: 2, preset: 'Mine' }, '/api/eq/in': { global: [], channels: [[]], numChannels: 1 },
    '/api/output-profile': { device: 'a', preset: 'Mine' }, '/api/output-devices': { devices: [{ uid: 'a', name: 'Desk', channels: 2 }, { uid: 'b', name: 'Phones', channels: 2 }], current: 'a' },
    '/api/input-devices': { devices: [], current: '' }, '/api/presets': { presets: ['Mine'] }, '/api/routing': routing(), '/api/routing/in': routing(),
  }
  await page.route('**/api/**', async (route) => {
    if (state.down) return route.abort()
    const path = new URL(route.request().url()).pathname, post = route.request().method() === 'POST'
    if (post) posted.push({ path, body: route.request().postDataJSON() })
    const a = answers[(post ? 'POST ' : '') + path], d = typeof a === 'function' ? a(post ? posted.at(-1)!.body : null) : a
    if (d === null) return route.fulfill({ status: 500, json: {} })
    return route.fulfill({ status: d?.error ? 500 : 200, json: d ?? (post ? {} : known[path] ?? {}) })
  })
  return { posted, known, state, to: (path: string) => posted.filter((p) => p.path === path).map((p) => p.body) }
}
const view = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true }).click()
const app = (id: number, name: string, bundleId = `com.${name}`) => ({ id, pid: id, name, bundleId, icon: '', level: 0, gain: 1, transport: 'none' })
const drag = (page: Page, name: string, v: number) => page.getByRole('slider', { name }).evaluate((el: HTMLInputElement, value) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, String(value)); el.dispatchEvent(new Event('input', { bubbles: true }))
}, v)

test('two faders moved right after each other both keep their last value', async ({ page }) => {
  const m = await mock(page, { '/api/app-mixer': { available: true, accessibility: true, apps: [app(1, 'One'), app(2, 'Two')] } })
  await page.goto('/'); await view(page, 'Apps')
  await expect(page.getByRole('slider', { name: 'One volume' })).toBeVisible()
  await page.evaluate(() => {
    const set = (name: string, v: string) => { const el = document.querySelector<HTMLInputElement>(`input[aria-label="${name} volume"]`)!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }
    set('One', '0.5'); set('One', '0.4'); set('Two', '0.3')
  })
  await expect.poll(() => m.to('/api/app-mixer/gain').map((b) => b.id).sort()).toEqual([1, 2])
})

test('the last move goes out when the page is closed', async ({ page }) => {
  const m = await mock(page, { '/api/app-mixer': { available: true, accessibility: true, apps: [app(1, 'One')] } })
  await page.goto('/'); await view(page, 'Apps')
  await expect(page.getByRole('slider', { name: 'One volume' })).toBeVisible()
  await page.evaluate(() => {
    const send = window.fetch; (window as any).kept = []
    window.fetch = (u, o) => { if (o?.method === 'POST') (window as any).kept.push(o.keepalive); return send(u, o) }
    const el = document.querySelector<HTMLInputElement>('input[aria-label="One volume"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, '0.2'); el.dispatchEvent(new Event('input', { bubbles: true }))
    window.dispatchEvent(new Event('pagehide'))
  })
  expect(await page.evaluate(() => (window as any).kept)).toEqual([true])
  await expect.poll(() => m.to('/api/app-mixer/gain').length).toBe(1)
})

test('tabs with the same number in two browsers are two tabs', async ({ page }) => {
  const tab = (title: string) => ({ id: 5, title, url: '', icon: '', audible: true, muted: false, playing: true, volume: 1 })
  const m = await mock(page, { '/api/app-mixer': { available: true, accessibility: true, apps: [app(1, 'Firefox'), app(2, 'Google Chrome')] },
    '/api/browser/tabs': { browsers: [{ browser: 'firefox', current: true, roles: true, tabs: [tab('Fox page')] }, { browser: 'chrome', current: true, roles: true, tabs: [tab('Chrome page')] }] } })
  await page.goto('/'); await view(page, 'Apps')
  await expect(page.getByRole('slider', { name: 'Fox page volume' })).toBeVisible()
  await drag(page, 'Fox page volume', 0.2)
  await expect.poll(() => m.to('/api/browser/tab-command').at(-1)).toMatchObject({ browser: 'firefox', tabId: 5, cmd: 'volume' })
  await expect(page.getByRole('slider', { name: 'Fox page volume' })).toHaveValue('0.2')
  await expect(page.getByRole('slider', { name: 'Chrome page volume' })).toHaveValue('0.75')      // 0 dB
})

test('an output that cannot be opened is said, and the one in use stays', async ({ page }) => {
  await mock(page, { 'POST /api/output-device': { error: 'Phones could not be opened.', current: 'a' }, '/api/setup': { device: 'VSC', microphone: 'granted', selected: false, status: '' } })
  await page.goto('/')
  await page.getByLabel('Loudspeakers or headphones').selectOption('b')
  await expect(page.getByRole('alert')).toContainText('Phones could not be opened.')
  await expect(page.getByLabel('Loudspeakers or headphones')).toHaveValue('a')
  await page.getByRole('alert').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('Undo and B are only about what is shown', async ({ page }) => {
  const m = await mock(page, { '/api/app-mixer': { available: true, accessibility: true, apps: [app(1, 'One')] } })
  await page.goto('/')
  await page.getByRole('button', { name: 'Add band' }).click()
  await expect.poll(() => m.to('/api/eq').length).toBe(1)
  await view(page, 'Apps')
  await page.locator('body').press('Meta+z'); await page.locator('body').press('b')
  await page.waitForTimeout(150)
  expect(m.to('/api/eq')).toHaveLength(1); expect(m.to('/api/eq/bypass')).toHaveLength(0)
  await view(page, 'EQ')
  await page.locator('body').press('Meta+z')
  await expect.poll(() => m.to('/api/eq').at(-1).global.length).toBe(1)
})

test('Routing can be undone, a dragged fader as one step', async ({ page }) => {
  const m = await mock(page)
  await page.goto('/'); await view(page, 'Routing')
  const undo = page.getByRole('button', { name: 'Undo' }), fader = page.getByRole('slider', { name: 'Source 1 volume' })
  await expect(undo).toBeDisabled()
  await fader.focus(); for (let i = 0; i < 4; i++) await fader.press('ArrowDown')
  await expect(fader).toHaveAttribute('aria-valuenow', '-4')
  await undo.click()
  await expect(fader).toHaveAttribute('aria-valuenow', '0'); await expect(undo).toBeDisabled()
  await expect.poll(() => m.to('/api/routing').at(-1)?.inputs[0].gain).toBe(1)
  await page.locator('[data-wire="0-0"]').click({ button: 'right', force: true })
  await expect(page.locator('[data-wire="0-0"]')).toHaveCount(1)
  await page.getByRole('switch', { name: 'Source 2 phase inverted' }).click()
  await page.locator('body').press('Meta+z')
  await expect(page.getByRole('switch', { name: 'Source 2 phase inverted' })).toHaveAttribute('aria-checked', 'false')
})

test('an engine that comes back is read again', async ({ page }) => {
  const m = await mock(page)
  await page.goto('/')
  await expect(page.locator('.strip')).toHaveCount(1)
  m.state.down = true
  await expect(page.getByText('The VSC engine is not running.')).toBeVisible()
  m.known['/api/eq'] = { ...m.known['/api/eq'], global: [BAND, BAND, BAND] }; m.known['/api/presets'] = { presets: ['Mine', 'Other'] }
  m.state.down = false
  await expect(page.getByText('The VSC engine is not running.')).toHaveCount(0)
  await expect(page.locator('.strip')).toHaveCount(3)
  await page.getByRole('tab', { name: 'Your presets' }).click()
  await expect(page.getByRole('button', { name: 'Other', exact: true })).toBeVisible()
})

test('a device whose pairing has ended is told so, not that the engine is off', async ({ page }) => {
  await mock(page); await page.goto('/'); await expect(page.locator('.strip')).toHaveCount(1)
  await page.route('**/api/**', (r) => r.fulfill({ status: 401, body: 'This device is not paired.' }))
  await expect(page.getByRole('alert')).toContainText('This device is not paired any more.'); await expect(page.getByText('The VSC engine is not running.')).toHaveCount(0)
})

test('a view that breaks leaves the others alone', async ({ page }) => {
  await mock(page, { '/api/routing': { master: 1, inputs: [], outputs: [], matrix: [], numInputs: 1e12, numOutputs: 2 } })
  await page.goto('/'); await view(page, 'Routing')
  await expect(page.getByRole('alert')).toContainText('This view has stopped working.')
  await view(page, 'EQ')
  await expect(page.locator('.strip')).toHaveCount(1)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('the list of headphones is replaced as a whole or not at all', async ({ page }) => {
  await mock(page)
  await page.route('https://api.github.com/**', (route) => {
    const u = route.request().url()
    return route.fulfill({ json: { tree: u.endsWith('master') ? [{ path: 'results', sha: 'r', type: 'tree' }] : u.endsWith('/r') ? [{ path: 'someone', sha: 's', type: 'tree' }]
      : Array.from({ length: 60 }, (_, i) => ({ path: `over-ear/Phone ${i}/Phone ${i} ParametricEQ.txt`, sha: 'x', type: 'blob' })) } })
  })
  let left = 30
  await page.route('https://raw.githubusercontent.com/**', (route) => (left-- > 0 ? route.fulfill({ body: 'Preamp: -2.0 dB\nFilter 1: ON PK Fc 100 Hz Gain 2.0 dB Q 1.00' }) : route.fulfill({ status: 429, body: 'slow down' })))
  await page.goto('/')
  await page.getByRole('tab', { name: 'Database' }).click()
  await expect(page.getByText(/^\d{4,} corrections/)).toBeVisible()
  await page.getByRole('button', { name: 'Update list' }).click()
  await expect(page.getByText('Not updated: GitHub allows no more requests for now, try again in an hour')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('vsc.autoeqCatalog'))).toBeNull()
  left = 1000
  await page.getByRole('button', { name: 'Update list' }).click()
  await expect(page.getByText('Up to date: 60 headphones')).toBeVisible()
  await page.getByPlaceholder('Search your headphones').fill('phone 42')
  await expect(page.getByRole('button', { name: 'Phone 42 · someone' })).toBeVisible()
})

test('a damaged measurement file cannot ask for the impossible', () => {
  const i = infoFrom({ cols: 1e9, rows: -3, step: 'x', tune: { bands: 1e7, gateMs: 0, maxBoost: 400, split: NaN } })
  expect([i.cols, i.rows, i.step]).toEqual([5, 1, 15])
  expect(i.tune).toMatchObject({ bands: 16, gateMs: 2, maxBoost: 12, split: TUNE.split })
  expect(infoFrom({ tune: TUNE }).tune).toEqual(TUNE)
})

test('a reflection that no wall explains is left unexplained', () => {
  // A room like a U, the loudspeaker in one arm and the seat in the other: no way leads over one wall.
  const corners = [[0, 0], [100, 0], [100, 400], [300, 400], [300, 0], [400, 0], [400, 500], [0, 500]]
  const t = { date: '', mic: '', later: 0, louder: 0, bass: [[], [], []], place: { wall: 40, left: 50, base: 600, seat: 60, high: 110, ear: 110 }, early: [{ side: 0, ms: 2.1, db: 0 }] }
  expect(explain({ ...ROOM, corners } as any, t as any)).toMatchObject([{ from: null }])
})
