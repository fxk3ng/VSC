import { test, expect, type Page } from '@playwright/test'

// The panel of the icon in the menu bar: /?menu
type Sent = { path: string; body: any }
async function open(page: Page, more: Record<string, unknown> = {}, hash = '') {
  const sent: Sent[] = [], listening = { now: 'headphones', headphones: { device: 'a', deviceName: 'Interface', label: 'HD 600', channel: 3 }, loudspeakers: { device: 'b', deviceName: 'Box', label: '' }, multichannel: { device: '', deviceName: '', label: '' } }
  const state: Record<string, unknown> = {
    '/api/output-profile': { device: 'a', preset: 'HD 600', listening }, '/api/eq': { global: [], channels: [[], []], numChannels: 2, bypass: false, place: 'headphones|a', room: { on: true } },
    '/api/output-devices': { devices: [{ uid: 'a', name: 'Interface', channels: 8 }], current: 'a' }, '/api/monitor': { mono: false, dim: false, mute: false },
    '/api/routing': { master: 0.5, inputs: [{ gain: 1, phase: false }], outputs: [{ gain: 1, phase: false }], matrix: [[true]], numInputs: 1, numOutputs: 1 },
    '/api/app-mixer': { available: true, accessibility: true, apps: [
      { id: 1, pid: 1, name: 'Player', bundleId: 'p', icon: '', gain: 1, inUse: true, transport: 'full' },
      { id: 2, pid: 2, name: 'Firefox', bundleId: 'f', icon: '', gain: 0.5, inUse: true, transport: 'extension' },
      { id: 3, pid: 3, name: 'Silent one', bundleId: 's', icon: '', gain: 1, inUse: false, transport: 'none' }] },
    '/api/app-mixer/levels': { levels: { 1: 0.3 } }, '/api/scenes': { scenes: ['Movie', 'Work'], active: 'Work' }, '/api/meters': { inputs: [], outputs: [0.2, 0.4] },
    '/api/now-playing': { apps: [{ id: 1, title: 'A song', artist: 'A band' }] },
    '/api/browser/tabs': { browsers: [{ browser: 'firefox', current: true, tabs: [{ id: 9, title: 'A film', url: 'https://example.com', icon: '', audible: true, muted: false, playing: true, volume: 0.8, inUse: true }] }] },
    ...more,
  }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() !== 'POST') return route.fulfill({ json: state[path] ?? {} })
    const body = route.request().postDataJSON(); sent.push({ path, body })
    return route.fulfill({ json: path === '/api/monitor' ? Object.assign(state[path] as object, body) : path === '/api/listening' ? { listening: { ...listening, now: body.mode }, device: 'b', preset: '' } : {} })
  })
  await page.setViewportSize({ width: 380, height: 700 })
  await page.goto('/?menu' + hash)
  await expect(page.getByLabel('Player volume', { exact: true })).toBeVisible()
  return { sent, state, last: (path: string) => sent.filter((s) => s.path === path).at(-1)?.body }
}

test('the panel shows what plays, and every control does its work', async ({ page }) => {
  const { sent, last } = await open(page)
  await expect(page.getByText('A song, A band')).toBeVisible()
  await expect(page.getByLabel('A film volume')).toBeVisible()
  await expect(page.getByText('Silent one')).toHaveCount(0)
  await expect(page.getByText('Interface 3/4')).toBeVisible()
  await page.getByRole('button', { name: 'Mute Player' }).click()
  await expect.poll(() => last('/api/app-mixer/gain')).toEqual({ id: 1, gain: 0 })
  await page.getByRole('button', { name: 'Mute Player' }).click()
  await expect.poll(() => last('/api/app-mixer/gain')).toEqual({ id: 1, gain: 1 })
  await page.getByRole('button', { name: 'Play or pause: Player' }).click()
  await expect.poll(() => last('/api/app-mixer/transport')).toEqual({ id: 1, cmd: 'playpause' })
  await page.getByRole('button', { name: 'Mute A film' }).click()
  await expect.poll(() => last('/api/browser/tab-command')).toEqual({ browser: 'firefox', tabId: 9, cmd: 'mute', value: 1 })
  await page.getByLabel('Master volume').press('ArrowUp')
  await expect.poll(() => last('/api/routing')?.master).toBeCloseTo(10 ** (-5 / 20), 3)
  await page.getByRole('button', { name: 'Dim' }).click()
  await expect(page.getByRole('button', { name: 'Dim' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'EQ', exact: true }).click()
  await expect.poll(() => last('/api/eq/bypass')).toEqual({ on: true, place: 'headphones|a' })
  await page.getByRole('button', { name: 'Movie' }).click()
  await expect.poll(() => last('/api/scenes/load')).toEqual({ name: 'Movie' })
  expect(sent.filter((s) => s.path === '/api/window' && s.body.do !== 'sizeMenu')).toEqual([])
})

test('switching to the loudspeakers opens up the room correction', async ({ page }) => {
  const { last } = await open(page), room = page.getByRole('button', { name: 'Room' })
  await expect(room).toBeDisabled()
  await page.getByRole('button', { name: '2.0 / 2.1' }).click()
  await expect.poll(() => last('/api/listening')).toEqual({ mode: 'loudspeakers' })
  await expect(room).toBeEnabled()
  await room.click()
  await expect.poll(() => last('/api/eq/room/bypass')?.on).toBe(true)
  await expect(room).toHaveAttribute('aria-pressed', 'false')
})

test('it opens the window, closes with Escape, and asks before it quits', async ({ page }) => {
  const { sent } = await open(page), asked = () => sent.filter((s) => s.path === '/api/window' && s.body.do !== 'sizeMenu').map((s) => s.body.do)
  await page.keyboard.press('Escape')
  await expect.poll(asked).toEqual(['closeMenu'])
  await page.getByRole('button', { name: 'Open VSC Engine' }).click()
  await expect.poll(asked).toEqual(['closeMenu', 'show'])
  await page.getByRole('button', { name: 'Quit VSC' }).click()
  expect(asked()).toHaveLength(2)
  await page.getByRole('button', { name: /Quit VSC/ }).click()
  await expect.poll(asked).toEqual(['closeMenu', 'show', 'quit'])
})

test('it says how high it is, and with little room only the apps scroll', async ({ page }) => {
  const { last, state } = await open(page)
  await expect.poll(async () => last('/api/window')?.height).toBe(await page.locator('.menu').evaluate((m) => m.offsetHeight))
  const before = last('/api/window').height
  const apps = Array.from({ length: 14 }, (_, i) => ({ id: 20 + i, pid: 1, name: `App ${i}`, bundleId: `b${i}`, icon: '', gain: 1, inUse: true, transport: 'none' }))
  state['/api/app-mixer'] = { available: true, accessibility: true, apps }
  await expect(page.getByLabel('App 13 volume')).toBeAttached()
  await expect.poll(() => last('/api/window').height).toBeGreaterThan(before + 400)
  await expect(page.getByRole('button', { name: 'Open VSC Engine' })).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole('button', { name: 'Headphones' })).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true)
  await page.getByLabel('App 13 volume').scrollIntoViewIfNeeded()
  await expect(page.getByLabel('App 13 volume')).toBeInViewport()
})

test('nothing plays, or the engine has a problem: it says so', async ({ page }) => {
  const { state } = await open(page)
  state['/api/app-mixer'] = { available: true, accessibility: true, apps: [] }; state['/api/browser/tabs'] = { browsers: [] }
  await expect(page.getByText('No app is playing.')).toBeVisible()
  await page.route('**/api/listening', (r) => r.fulfill({ json: { error: 'That output is not there.' } }))
  await page.getByRole('button', { name: 'Multichannel' }).click()
  await expect(page.getByRole('alert')).toContainText('That output is not there.')
  await expect(page.getByRole('button', { name: 'Headphones' })).toHaveAttribute('aria-pressed', 'true')
})

// A click on the icon with the Option key held: /?menu#more
const DEVICES = {
  '/api/output-devices': { devices: [{ uid: 'a', name: 'Interface', channels: 8 }, { uid: 'b', name: 'Box', channels: 2 }], current: 'a' }, '/api/input-devices': { devices: [{ uid: 'm', name: 'Lectern', inputChannels: 1 }], current: '', active: false },
  '/api/audio-settings': { sampleRate: 48000, bufferSize: 512, sampleRates: [44100, 48000, 96000], bufferSizes: [128, 256, 512] }, '/api/presets': { presets: ['HD 600', 'Night'] },
  '/api/speakers': { upmix: true, even: false, layout: '5', sub: true }, '/api/settings': { ducking: { enabled: true, db: 12, attackMs: 80, releaseMs: 400, triggers: ['p'] } },
}
test('with the Option key there is more, and all of it works', async ({ page }) => {
  const { last } = await open(page, DEVICES, '#more'), more = page.getByRole('region', { name: 'More' })
  await expect(page.getByText('Silent one')).toBeVisible(); await expect(more.getByText('10.7 ms')).toBeVisible()
  await more.getByLabel('Output of your headphones').selectOption('b'); await expect.poll(() => last('/api/listening')).toEqual({ mode: 'headphones', device: 'b', recall: true })
  await more.getByLabel('Channels of your headphones').selectOption('5'); await expect.poll(() => last('/api/listening')).toEqual({ mode: 'headphones', device: 'a', channel: 5 })
  await more.getByLabel('Microphone').selectOption('m'); await expect.poll(() => last('/api/input-device')).toEqual({ uid: 'm' })
  await more.getByLabel('Buffer size').selectOption('128'); await expect.poll(() => last('/api/audio-settings')).toEqual({ sampleRate: 48000, bufferSize: 128 })
  await more.getByLabel('EQ preset').selectOption('Night'); await expect.poll(() => last('/api/presets/load')).toEqual({ name: 'Night', only: 'eq' })
  await more.getByLabel('Ducking in dB').fill('20'); await expect.poll(() => last('/api/settings/ducking')).toMatchObject({ enabled: true, db: 20, triggers: ['p'] })
  await more.getByRole('button', { name: 'Ducking', exact: true }).click(); await expect.poll(() => last('/api/settings/ducking')).toMatchObject({ enabled: false })
  await page.getByRole('button', { name: 'Restart audio' }).click(); await expect.poll(() => last('/api/output-device')).toEqual({ uid: 'b' })          // which the answer above said
  const db = page.getByLabel('Player volume in dB'); await db.fill('-6'); await db.press('Enter'); await expect.poll(() => last('/api/app-mixer/gain')?.gain).toBeCloseTo(0.501, 2)
  await db.focus(); await db.press('Escape'); expect(last('/api/window')?.do).not.toBe('closeMenu')          // that was for the field
  await page.keyboard.press('Escape'); await expect.poll(() => last('/api/window')?.do).toBe('closeMenu')
})
test('upmix only where there are loudspeakers for it', async ({ page }) => {
  await open(page, DEVICES, '#more'); const upmix = page.getByRole('button', { name: 'Upmix', exact: true }); await expect(upmix).toBeDisabled()
  const { last } = await open(page, { ...DEVICES, '/api/output-profile': { device: 'a', preset: '', listening: { now: 'multichannel', headphones: { device: 'a' }, loudspeakers: { device: 'b' }, multichannel: { device: 'a' } } } }, '#more')
  await page.reload(); await expect(upmix).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'As loud as stereo' }).click(); await expect.poll(() => last('/api/speakers')).toMatchObject({ even: true })
  await upmix.click(); await expect.poll(() => last('/api/speakers')).toMatchObject({ upmix: false }); await expect(page.getByRole('button', { name: 'As loud as stereo' })).toBeDisabled()
})
test('the usual controls stay where they are when there is more', async ({ page }) => {
  const { last } = await open(page, DEVICES), at = async () => Promise.all(['Headphones', 'Mute Master', 'Mono', 'Mute Player'].map(async (name) => page.getByRole('button', { name, exact: true }).boundingBox()))
  await expect(page.getByRole('region', { name: 'More' })).toHaveCount(0); const before = await at(), low = last('/api/window').height
  await page.evaluate(() => { location.hash = 'more' }); await expect(page.getByLabel('Sample rate')).toHaveValue('48000'); await expect.poll(() => last('/api/window').height).toBeGreaterThan(low + 200)
  expect(await at()).toEqual(before); expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(380)
  await page.evaluate(() => { location.hash = '' }); await expect.poll(() => last('/api/window').height).toBe(low)
})

test('the tabs of a browser fold away, and stay so', async ({ page }) => {
  await open(page)
  const tab = page.getByLabel('A film volume'), fold = page.getByRole('button', { name: 'Firefox · 1 tab' })
  await expect(fold).toHaveAttribute('aria-expanded', 'true'); await expect(tab).toBeVisible()
  const top = (await fold.boundingBox())!.y
  await fold.click(); await expect(tab).toHaveCount(0); await expect(fold).toHaveAttribute('aria-expanded', 'false')
  expect((await fold.boundingBox())!.y).toBeCloseTo(top, 0)                                       // still under the pointer
  await expect(page.getByLabel('Firefox volume')).toBeVisible()
  await expect(page.getByRole('button', { name: /^Player/ })).toHaveCount(0)                       // nothing to fold there
  await page.reload(); await expect(fold).toHaveAttribute('aria-expanded', 'false'); await expect(tab).toHaveCount(0)
  await page.locator('.menu-row .pic').nth(2).click(); await expect(tab).toBeVisible()            // the icon does it, too
})

test('what is folded in the window is folded in the panel at once', async ({ page, context }) => {
  await open(page)
  const other = await context.newPage(); await other.goto('/licenses.txt')
  await other.evaluate(() => localStorage.setItem('vsc.tabsCollapsed', JSON.stringify({ firefox: true })))
  await expect(page.getByLabel('A film volume')).toHaveCount(0)
  await page.getByRole('button', { name: 'Firefox · 1 tab' }).click(); await expect(page.getByLabel('A film volume')).toBeVisible()
  expect(await other.evaluate(() => localStorage.getItem('vsc.tabsCollapsed'))).toBe('{"firefox":false}')
})

test('the Option key alone changes between less and more', async ({ page }) => {
  const { last } = await open(page, DEVICES), output = page.locator('.menu-more')
  await expect.poll(() => last('/api/window')).toMatchObject({ do: 'sizeMenu', more: false })
  await page.keyboard.press('Alt'); await expect(output).toBeVisible()
  await expect.poll(() => last('/api/window')).toMatchObject({ do: 'sizeMenu', more: true })
  const db = page.getByTitle('Player volume in dB').or(page.locator('.menu-row .gain input').nth(1)).first(); await db.click()
  await page.keyboard.press('Alt'); await expect(output).toBeVisible()                            // in a field it may be part of a character
  await page.locator('.menu .logo').click(); await page.locator('body').evaluate(() => (document.activeElement as HTMLElement).blur())
  await page.keyboard.press('Alt'); await expect(output).toHaveCount(0)
  await expect.poll(() => last('/api/window')).toMatchObject({ do: 'sizeMenu', more: false })
  await page.evaluate(() => { location.hash = 'more' }); await expect(output).toBeVisible()       // as the engine does it for the next click
})
