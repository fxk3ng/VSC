import { test, expect, type Page } from '@playwright/test'

// The EQ of the output has two stages: the loudspeaker, and the room.
type Call = { path: string; body: any }
const band = (frequency: number, gainDb: number) => ({ enabled: true, type: 0, frequency, gainDb, q: 4, lfoOn: false, lfoRateHz: 1, lfoDepth: 0.5, lfoShape: 0 })
async function open(page: Page, calls: Call[], now = 'loudspeakers') {
  const none = { global: [], channels: [[], []], trimDb: 0, on: true, label: '' }
  const racks: any = {
    loudspeakers: { global: [band(900, -4)], channels: [[], []], trimDb: 0, preset: 'KEF LS50', room: { global: [], channels: [[band(45, -9), band(110, -5)], [band(60, -7)]], trimDb: -2, on: true, label: 'Monitors, room · measured (3 positions)' } },
    headphones: { global: [band(3000, 2)], channels: [[], []], trimDb: -2, preset: 'HD 650', room: none } }
  const listening = () => ({ now, headphones: { device: 'phones', deviceName: '', label: '' }, loudspeakers: { device: 'mon', deviceName: '', label: '' } })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, r = racks[now], json = (d: any) => route.fulfill({ json: d })
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON(); calls.push({ path, body })
      if (path === '/api/eq') racks[now] = { ...body, preset: body.label, room: body.room ?? r.room }
      if (path === '/api/eq/room') r.room = body
      if (path === '/api/eq/room/bypass') { r.room = { ...r.room, on: !body.on }; return json({ bypass: body.on }) }
      if (path === '/api/presets/load') { Object.assign(r, { global: [band(200, 3)], preset: body.name }); return json({ eq: { global: r.global, channels: [[], []], numChannels: 2, trimDb: 0 } }) }
      if (path === '/api/listening') { now = body.mode; return json({ device: 'mon', preset: racks[now].preset, listening: listening(), eq: { ...racks[now], numChannels: 2 } }) }
      return json({})
    }
    if (path === '/api/eq') return json({ ...r, numChannels: 2 })
    if (path === '/api/output-profile') return json({ device: 'mon', preset: r.preset, listening: listening() })
    if (path === '/api/output-devices') return json({ current: 'mon', devices: [{ uid: 'mon', name: 'Monitors', channels: 2 }, { uid: 'phones', name: 'Interface', channels: 2 }] })
    if (path === '/api/presets') return json({ presets: ['Evening'] })
    if (path === '/api/audio-settings') return json({ sampleRate: 48000, bufferSize: 512, sampleRates: [48000], bufferSizes: [512] })
    return json({})
  })
  await page.goto('/')
  await page.waitForLoadState('networkidle')
}
const stage = (page: Page, name: RegExp) => page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name })
const on = (page: Page, name: string) => page.getByRole('switch', { name: `${name} on` })
const bands = (page: Page) => page.getByRole('region', { name: /^Band \d+$/ })
const posts = (calls: Call[], path: string) => calls.filter((c) => c.path === path).map((c) => c.body)

test('the room is a stage of its own: edited, undone, switched off, and no preset changes it', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls)
  await expect(stage(page, /^Loudspeaker/)).toHaveAttribute('aria-expanded', 'true')
  await expect(bands(page)).toHaveCount(1)
  await expect(page.locator('path.other')).toHaveCount(2)                       // what the room stage does, left and right
  await stage(page, /^Room/).click()
  await expect(page.getByRole('group', { name: 'Channels to edit' }).getByRole('button', { name: /^Left/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(bands(page)).toHaveCount(2)                                      // straight to where the filters are
  await expect(page.locator('path.other')).toHaveCount(1)

  await page.getByRole('button', { name: 'Add band' }).click()
  await expect.poll(() => posts(calls, '/api/eq/room').length).toBe(1)
  const sent = posts(calls, '/api/eq/room')[0]
  expect(sent.channels.map((c: any) => c.length)).toEqual([3, 1]); expect(sent).toMatchObject({ label: 'Monitors, room · measured (3 positions) · changed', trimDb: -2 })
  await expect(stage(page, /^Room/)).toContainText('changed')
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => posts(calls, '/api/eq/room').at(-1).channels[0].length).toBe(2)
  expect(posts(calls, '/api/eq/room').at(-1).label).toBe('Monitors, room · measured (3 positions)')      // and it is called as before
  await expect(stage(page, /^Room/)).not.toContainText('changed')
  await page.keyboard.press('b')                                                // the one that is open
  await expect.poll(() => posts(calls, '/api/eq/room/bypass')).toEqual([{ on: true }])
  await expect(on(page, 'Room')).not.toBeChecked(); await expect(on(page, 'Loudspeaker')).toBeChecked()
  expect(posts(calls, '/api/eq')).toEqual([]); expect(posts(calls, '/api/eq/bypass')).toEqual([])

  await stage(page, /^Loudspeaker/).click()
  await expect(page.locator('path.other')).toHaveCount(0)                       // it is switched off
  await on(page, 'Room').click()

  await page.getByRole('tab', { name: 'Your presets' }).click()
  await page.getByRole('list', { name: 'Your presets' }).getByRole('button', { name: 'Evening', exact: true }).click()
  await expect(stage(page, /^Loudspeaker/)).toContainText('Evening')
  await page.getByRole('tab', { name: 'Edit by hand' }).click()
  await expect(stage(page, /^Loudspeaker/)).toHaveAttribute('aria-expanded', 'true')
  await expect(bands(page)).toHaveCount(1)
  await stage(page, /^Room/).click(); await expect(bands(page)).toHaveCount(2)
  await page.reload(); await stage(page, /^Room/).click()
  await expect(bands(page)).toHaveCount(2)
})

test('headphones have no room stage', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls)
  await stage(page, /^Room/).click()
  await page.getByRole('group', { name: 'Listen with' }).getByRole('button', { name: 'Headphones' }).click()
  await expect(stage(page, /^Room/)).toHaveCount(0); await expect(stage(page, /^Headphones/)).toHaveAttribute('aria-expanded', 'true')
  await expect(bands(page)).toHaveCount(1); await expect(page.locator('path.other')).toHaveCount(0)
  await page.getByRole('button', { name: 'Add band' }).click()
  await expect.poll(() => posts(calls, '/api/eq').length).toBe(1)
  expect(posts(calls, '/api/eq')[0]).toMatchObject({ trimDb: -2 }); expect(posts(calls, '/api/eq/room')).toEqual([])
})

test('Undo is one list for both stages, brings back names, and shows what it changed', async ({ page }) => {
  const calls: Call[] = []
  await open(page, calls)
  await page.getByRole('tab', { name: 'Your presets' }).click()
  await page.getByRole('button', { name: 'Evening', exact: true }).click()      // a preset can be undone, too
  await expect(stage(page, /^Loudspeaker/)).toContainText('Evening')
  await expect(page.getByRole('list', { name: 'Your presets' })).toContainText('In use')
  await stage(page, /^Room/).click(); await page.getByRole('button', { name: 'Remove correction' }).click()
  await expect(stage(page, /^Room/)).toContainText('No correction'); await expect(on(page, 'Room')).toHaveCount(0)
  await stage(page, /^Loudspeaker/).click()
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(stage(page, /^Room/)).toHaveAttribute('aria-expanded', 'true'); await expect(stage(page, /^Room/)).toContainText('Monitors, room')
  await expect(stage(page, /^Loudspeaker/)).toContainText('Evening')
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(stage(page, /^Loudspeaker/)).toHaveAttribute('aria-expanded', 'true'); await expect(stage(page, /^Loudspeaker/)).toContainText('KEF LS50')
  await expect.poll(() => posts(calls, '/api/eq').at(-1)).toMatchObject({ label: 'KEF LS50' })
  expect(posts(calls, '/api/eq').at(-1).global[0].frequency).toBe(900)
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled()
})
