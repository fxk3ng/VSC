import { test, expect, type Page } from '@playwright/test'

// Rules that hold in every view: blue means "you hear this", nothing moves under
// the pointer, and what cannot be right is said.
const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
const band = { enabled: true, type: 0, frequency: 900, gainDb: -4, q: 1 }
async function open(page: Page, o: { now?: string; output?: string; label?: string; bands?: object[] } = {}) {
  let eq: any = { global: o.bands ?? [band], channels: [[], []], trimDb: 0, preset: o.label ?? 'Genelec 8030A · Spinorama (ASR)' }, now = o.now ?? 'loudspeakers'
  const listening = () => ({ now, headphones: { device: 'phones', deviceName: '', label: '' }, loudspeakers: { device: 'mon', deviceName: '', label: '' } })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any) => route.fulfill({ json: d })
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON()
      if (path === '/api/eq') eq = { ...body, preset: body.label }
      if (path === '/api/eq/bypass') { eq = { ...eq, bypass: body.on }; return json({ bypass: body.on }) }
      if (path === '/api/listening') { now = body.mode; return json({ device: o.output ?? 'mon', preset: eq.preset, listening: listening(), eq: { ...eq, numChannels: 2 } }) }
      return json({})
    }
    if (path === '/api/eq') return json({ ...eq, numChannels: 2 })
    if (path === '/api/output-profile') return json({ device: o.output ?? 'mon', preset: eq.preset, listening: listening() })
    if (path === '/api/output-devices') return json({ current: o.output ?? 'mon', devices: [{ uid: 'mon', name: 'Monitors', channels: 2 }, { uid: 'BuiltInSpeakerDevice', name: 'MacBook Air Speakers', channels: 2 }] })
    if (path === '/api/routing') return json({ master: 1, inputs: strips(2), outputs: strips(2), numInputs: 2, numOutputs: 2, matrix: [[true, false], [false, true]] })
    if (path === '/api/presets') return json({ presets: ['Evening'] })
    if (path === '/api/audio-settings') return json({ sampleRate: 48000, bufferSize: 512, sampleRates: [48000], bufferSizes: [512] })
    return json({})
  })
  await page.goto('/')
  await page.waitForLoadState('networkidle')
}
const view = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true }).click()
const VIEWS = ['EQ', 'Routing', 'Apps', 'Microphone', 'Loudspeakers', 'Measure']

test('blue is only what is on: where you are is marked in white', async ({ page }) => {
  await open(page)
  const blue = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('button, input[type=checkbox]')].filter((b) => getComputedStyle(b).backgroundColor === 'rgb(124, 196, 255)')
    .map((b) => b.getAttribute('aria-label') ?? b.textContent!.trim()))
  const accent = await page.evaluate(() => { const d = document.createElement('i'); d.style.color = 'var(--accent)'; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c })
  expect(accent).toBe('rgb(124, 196, 255)')                                    // else blue() would find nothing
  await expect.poll(blue).toEqual(['2.0 / 2.1', 'Loudspeaker on', 'Band 1 on'])        // what plays, its stage, its band
  await page.getByRole('switch', { name: 'Loudspeaker on' }).uncheck()
  await expect.poll(blue).toEqual(['2.0 / 2.1', 'Band 1 on'])
  for (const tab of ['Database', 'Your presets', 'Measurement']) {
    await page.getByRole('tab', { name: tab }).click()
    await expect.poll(blue, tab).toEqual(['2.0 / 2.1'])
  }
})

test('the bar on top stays where it is in every view', async ({ page }) => {
  await open(page)
  for (const width of [1440, 1280, 800, 420]) {
    await page.setViewportSize({ width, height: 800 })
    const at = []
    for (const v of VIEWS) { await view(page, v); at.push(JSON.stringify(await page.getByRole('button', { name: 'Mute', exact: true }).first().boundingBox())) }
    expect(new Set(at).size, `at ${width}`).toBe(1)
  }
})

for (const width of [1280, 800, 420]) test(`the plot does not move with the first band, at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 })
  await open(page, { bands: [], label: '' })
  const at = () => page.getByRole('group', { name: 'EQ curve' }).evaluate((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y + scrollY, r.width, r.height] }), before = await at()
  await page.getByRole('button', { name: 'Add band' }).click()
  await expect(page.getByRole('switch', { name: 'Loudspeaker on' })).toBeChecked()
  expect(await at()).toEqual(before)
})

test('a correction for something else than the loudspeakers of the Mac is pointed out', async ({ page }) => {
  await open(page, { output: 'BuiltInSpeakerDevice' })
  const note = page.getByText(/^This correction is for/)
  await expect(note).toContainText('This correction is for the Genelec 8030A, but the loudspeakers of your Mac are playing.')
  await page.getByRole('switch', { name: 'Loudspeaker on' }).uncheck()
  await expect(note).toHaveCount(0)
})

test('it says nothing where it cannot know, and headphones on the loudspeakers can be put right', async ({ page }) => {
  await open(page, { output: 'BuiltInSpeakerDevice', label: 'Apple MacBook Air 13 · Spinorama (ASR)' })
  const note = page.getByText(/^This correction is for/)
  await expect(page.getByRole('list', { name: 'Signal chain' })).toContainText('Apple MacBook Air 13')
  await expect(note).toHaveCount(0)
  await page.getByRole('button', { name: 'Headphones' }).click()
  await expect(note).toContainText('is for headphones')
  await note.getByRole('button', { name: 'Switch to loudspeakers' }).click()
  await expect(note).toHaveCount(0)
})

test('everything in the EQ can be reached with the keyboard', async ({ page }) => {
  await open(page)
  await page.getByRole('tab', { name: 'Edit by hand' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Measurement' })).toBeFocused(); await expect(page.getByRole('tab', { name: 'Measurement' })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Remove correction' })).toBeFocused()
  await page.getByRole('switch', { name: 'Loudspeaker on' }).focus(); await page.keyboard.press('Space')
  await expect(page.getByRole('switch', { name: 'Loudspeaker on' })).not.toBeChecked()
  await page.getByRole('list', { name: 'Signal chain' }).getByRole('button', { name: /^Output/ }).focus(); await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Output' })).toBeVisible()
})
