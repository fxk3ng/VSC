import { test, expect, type Page } from '@playwright/test'

const FILE = `EQ for KEF LS50 computed from ASR data
Preference Score 4.59 with EQ 6.31

Preamp: -2.3 dB

Filter  1: ON LS Fc   102 Hz Gain +2.96 dB Q 0.48
Filter  2: ON PK Fc   404 Hz Gain -0.88 dB Q 1.17
`
type Call = { path: string; body: any }
async function open(page: Page, calls: Call[], o: { gone?: boolean; fewer?: boolean } = {}) {
  const kept: any = { headphones: { device: 'phones', deviceName: 'Interface', label: 'HD 650' }, loudspeakers: { device: '', deviceName: '', label: '' } }
  const rack: any = { headphones: { global: [{ type: 0, frequency: 500, gainDb: 3, q: 1, enabled: true }], channels: [[], []], trimDb: -3 }, loudspeakers: { global: [], channels: [[], []], trimDb: 0 } }
  let now = 'headphones'
  const device = () => kept[now].device || 'phones'
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON(); calls.push({ path, body })
      if (path === '/api/eq') { rack[now] = body; kept[now].label = body.label }
      if (path === '/api/eq/bypass') return route.fulfill({ json: { bypass: body.on } })
      if (path === '/api/listening') {
        if (o.gone && body.mode === 'loudspeakers') return route.fulfill({ status: 409, json: { error: 'Monitors is not connected.', listening: { now, ...kept } } })
        if (body.device) { const k = kept[body.mode]; k.channel = body.channel ?? (k.device === body.device ? k.channel : 0); k.device = body.device }
        else now = body.mode
        return route.fulfill({ json: { device: device(), preset: kept[now].label, listening: { now, ...kept }, eq: { ...rack[now], numChannels: 2 } } })
      }
      return route.fulfill({ json: {} })
    }
    if (path === '/api/eq') return route.fulfill({ json: { ...rack[now], numChannels: 2, preset: kept[now].label } })
    if (path === '/api/audio-settings') return route.fulfill({ json: { sampleRate: 48000, bufferSize: 256, sampleRates: [48000], bufferSizes: [256] } })
    if (path === '/api/output-profile') return route.fulfill({ json: { device: device(), preset: kept[now].label, listening: { now, ...kept } } })
    if (path === '/api/output-devices') return route.fulfill({ json: { current: device(), devices: [{ uid: 'phones', name: 'Interface', channels: 2 }, { uid: 'mon', name: 'Monitors', channels: 2 }, { uid: 'ifc', name: 'Babyface', channels: 6, channelNames: ['AN 1', 'AN 2', 'PH 3', 'PH 4', '5', '6'] }].map((d) => (o.fewer && d.uid === 'ifc' ? { ...d, channels: 2 } : d)) } })
    return route.fulfill({ json: {} })
  })
  await page.route('https://api.github.com/**', (r) => r.fulfill({ json: { tree: [
    { type: 'tree', path: 'KEF LS50' }, { type: 'blob', path: 'KEF LS50/iir.txt' }, { type: 'blob', path: 'KEF LS50/iir-autoeq.txt' }, { type: 'blob', path: 'KEF LS50/iir-autoeq-dbx-1215.txt' }, { type: 'blob', path: 'KEF LS50/conf-autoeq.json' },
    { type: 'blob', path: 'JBL CFR2/iir.txt' }, { type: 'blob', path: 'No Eq/conf-autoeq.json' }] } }))
  await page.route('https://raw.githubusercontent.com/**', (r) => {
    const f = decodeURIComponent(new URL(r.request().url()).pathname).split('/datas/eq/')[1]
    calls.push({ path: f, body: null })
    return r.fulfill({ body: { 'KEF LS50/iir.txt': 'iir-autoeq.txt', 'KEF LS50/iir-autoeq.txt': FILE, 'JBL CFR2/iir.txt': 'Preamp: -1 dB\nFilter  1: ON BP Fc    78 Hz Gain -1.50 dB Q 0.28\n' }[f] ?? '' })
  })
  await page.goto('/')
  await page.waitForLoadState('networkidle')
}
const button = (page: Page, name: string) => page.getByRole('group', { name: 'Listen with' }).getByRole('button', { name })
const database = async (page: Page) => { await view(page, 'EQ').click(); await page.getByRole('tab', { name: 'Database' }).click() }
const view = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true })
const card = (page: Page, name: RegExp) => page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name })
const bands = (page: Page) => page.getByRole('region', { name: /^Band \d+$/ })
const posts = (calls: Call[], path: string) => calls.filter((c) => c.path === path).map((c) => c.body)

test('a loudspeaker is found and loaded, and one button goes back and forth', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls)
  await expect(button(page, 'Headphones')).toHaveAttribute('aria-pressed', 'true')
  await database(page)
  await expect(card(page, /^Headphones/)).toContainText('HD 650')
  await expect(card(page, /^Room/)).toHaveCount(0)
  await button(page, '2.0 / 2.1').click()
  const pop = page.getByRole('main')
  await expect(card(page, /^Room/)).toContainText('No correction')
  expect(calls.filter((c) => c.path.includes('KEF'))).toEqual([])
  await pop.getByRole('button', { name: 'Load the list' }).click()
  await expect(pop.getByText(/^2 loudspeakers/)).toBeVisible()
  await pop.getByPlaceholder('Search your loudspeakers').fill('ls50 kef')
  await expect(pop.getByRole('list', { name: 'Loudspeakers' }).getByRole('button')).toHaveText(['KEF LS50'])
  await pop.getByRole('button', { name: 'KEF LS50' }).click()
  await expect(card(page, /^Loudspeaker/)).toContainText('KEF LS50 · Spinorama (ASR)')

  // It went to the loudspeakers, not over the headphone correction.
  await expect(button(page, '2.0 / 2.1')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => posts(calls, '/api/eq').length).toBe(1)
  expect(calls.findIndex((c) => c.path === '/api/listening')).toBeLessThan(calls.findIndex((c) => c.path === '/api/eq'))
  const sent = posts(calls, '/api/eq')[0]
  expect(sent.global).toMatchObject([{ type: 1, frequency: 102, gainDb: 2.96, q: 0.48 }, { type: 0, frequency: 404, gainDb: -0.88, q: 1.17 }])
  expect(sent.label).toBe('KEF LS50 · Spinorama (ASR)')
  expect(sent.trimDb).toBeLessThanOrEqual(-2.9)                       // the file says -2.3, which would clip
  await page.getByRole('switch', { name: 'Loudspeaker on' }).uncheck()
  await expect.poll(() => posts(calls, '/api/eq/bypass')).toEqual([{ on: true }])
  await page.getByRole('switch', { name: 'Loudspeaker on' }).check()
  await page.getByRole('button', { name: 'Remove correction' }).click()
  await expect.poll(() => posts(calls, '/api/eq').at(-1)).toMatchObject({ global: [], label: '', trimDb: 0 })
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => posts(calls, '/api/eq').at(-1).global.length).toBe(2)
  await pop.getByRole('button', { name: 'KEF LS50', exact: true }).click()
  await expect.poll(() => posts(calls, '/api/eq').at(-1).label).toBe('KEF LS50 · Spinorama (ASR)')
  await expect(pop.getByRole('list', { name: 'Loudspeakers' })).toContainText('In use')
  await page.getByRole('tab', { name: 'Edit by hand' }).click()
  await expect(bands(page)).toHaveCount(2)

  await button(page, 'Headphones').click()
  await expect(bands(page)).toHaveCount(1)
  await expect(card(page, /^Headphones/)).toContainText('HD 650')
  await button(page, '2.0 / 2.1').click()
  await expect(bands(page)).toHaveCount(2)
  await expect(card(page, /^Loudspeaker/)).toContainText('KEF LS50')
  await expect(button(page, '2.0 / 2.1')).toHaveAttribute('title', /KEF LS50/)
})

test('the last edit goes to what was in use, also right before the switch', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls)
  await page.evaluate(() => {                                         // both within one frame, before the delayed save
    const s = document.querySelector<HTMLInputElement>('.strip .fader')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(s, '7')
    s.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await page.evaluate(() => document.querySelector<HTMLElement>('[aria-label="Listen with"] [aria-label="2.0 / 2.1"]')!.click())
  await expect.poll(() => posts(calls, '/api/listening').length).toBe(1)
  await expect(bands(page)).toHaveCount(0)
  const order = calls.map((c) => c.path).filter((p) => p === '/api/eq' || p === '/api/listening')
  expect(order).toEqual(['/api/eq', '/api/listening'])
  expect(posts(calls, '/api/eq')[0].global[0].gainDb).toBe(7)
})

test('problems with the database are said plainly', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls)
  await database(page)
  await button(page, '2.0 / 2.1').click()
  const pop = page.getByRole('main')
  await pop.getByRole('button', { name: 'Load the list' }).click()
  await pop.getByPlaceholder('Search your loudspeakers').fill('cfr2')
  await pop.getByRole('button', { name: 'JBL CFR2' }).click()
  await expect(pop.getByText('needs a filter that VSC does not have')).toBeVisible()
  expect(posts(calls, '/api/eq')).toEqual([])

  // The list stays; without the internet it says so when it is needed.
  await page.reload(); await database(page)
  await expect(pop.getByText(/^2 loudspeakers/)).toBeVisible()
  await page.route('https://api.github.com/**', (r) => r.abort())
  await pop.getByRole('button', { name: 'Update list' }).click()
  await expect(pop.getByText('GitHub cannot be reached')).toBeVisible()
})

test('loudspeakers that are not connected: nothing changes, and it says why', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls, { gone: true })
  await button(page, '2.0 / 2.1').click()
  await expect(page.getByRole('alert')).toContainText('Monitors is not connected.')
  await expect(button(page, 'Headphones')).toHaveAttribute('aria-pressed', 'true')
  await expect(bands(page)).toHaveCount(1)
  await page.getByRole('alert').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('headphones and loudspeakers each get a device and channels', async ({ page }) => {
  const calls: Call[] = [], o = { fewer: false }
  await open(page, calls, o)
  await page.getByRole('button', { name: 'Settings' }).click()
  const panel = page.getByRole('region', { name: 'Settings' })
  const box = (name: string) => panel.getByRole('combobox', { name })
  await expect(box('Channels of your headphones')).toBeDisabled()                     // a stereo device
  await expect(box('Channels of your headphones')).toHaveText('Channels 1/2')
  await expect(box('Output of your stereo loudspeakers').locator('option:checked')).toHaveText('The output in use')
  await expect(box('Channels of your stereo loudspeakers')).toHaveCount(0)

  // Both on one interface, on different channels.
  await box('Output of your stereo loudspeakers').selectOption('ifc')
  await expect(box('Channels of your stereo loudspeakers').locator('option')).toHaveText(['All 6, as in Routing', 'Channels 1/2: AN 1, AN 2', 'Channels 3/4: PH 3, PH 4', 'Channels 5/6'])
  await box('Channels of your stereo loudspeakers').selectOption('1')
  await box('Output of your headphones').selectOption('ifc')
  await box('Channels of your headphones').selectOption('3')
  await expect.poll(() => posts(calls, '/api/listening')).toEqual([
    { mode: 'loudspeakers', device: 'ifc', recall: true }, { mode: 'loudspeakers', device: 'ifc', channel: 1 },
    { mode: 'headphones', device: 'ifc', recall: true }, { mode: 'headphones', device: 'ifc', channel: 3 }])
  await expect(page.locator('.state')).toContainText('Babyface 3/4')
  await button(page, '2.0 / 2.1').click()
  await expect(page.locator('.state')).toContainText('Babyface 1/2')
  await expect(panel.getByRole('button', { name: '2.0 / 2.1' })).toHaveAttribute('aria-pressed', 'true')
  await panel.getByRole('button', { name: 'Headphones' }).click()
  await expect(page.locator('.state')).toContainText('Babyface 3/4')
  await expect(button(page, '2.0 / 2.1')).toHaveAttribute('title', /Babyface 1\/2/)

  // The same choice at the end of the signal chain.
  await page.getByRole('button', { name: 'Settings' }).click(); await view(page, 'EQ').click()
  await card(page, /^Output/).click()
  const pop = page.getByRole('main')
  await expect(pop.getByRole('combobox', { name: 'Channels of your headphones' })).toHaveValue('3')
  await pop.getByRole('combobox', { name: 'Output of your headphones' }).selectOption('phones')
  await expect(pop.getByRole('combobox', { name: 'Channels of your headphones' })).toBeDisabled()
  await pop.getByRole('combobox', { name: 'Output of your headphones' }).selectOption('ifc')
  await pop.getByRole('combobox', { name: 'Channels of your headphones' }).selectOption('5')

  // An interface can lose channels at a high sample rate.
  await expect(page.getByRole('alert')).toHaveCount(0)
  o.fewer = true
  await expect(page.getByRole('alert')).toContainText('No sound: Babyface has no channels 5/6')
  await expect(pop.getByRole('combobox', { name: 'Channels of your headphones' }).locator('option:checked')).toHaveText('Channels 5/6 (not available)')
})
