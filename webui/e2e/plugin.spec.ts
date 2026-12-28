import { test, expect, type Page } from '@playwright/test'

// A plugin in the playback and in the recording. The engine is made up here.
const none = () => ({ id: '', name: '', maker: '', problem: '', loaded: false, on: true, first: 1, count: 2, window: false, delay: 0, delayMs: 0, load: 0 }) as any
const list = [['AUDelay', 'Apple', '', 'Audio Unit'], ['Refuses', 'Bad', ''], ['Linear EQ', 'Exact', 'EQ'], ['Limiter', 'Loud', 'Dynamics'], ['Old (m)', 'Waves', '', 'Audio Unit'], ['Old (s)', 'Waves', '', 'Audio Unit']]
  .map(([name, maker, kind, format = 'VST3']) => ({ id: `${name}-1`, name, maker, kind, format }))
const LIMITER = list[3]
async function open(page: Page, o: { playback?: object; plugins?: object[]; inputs?: number; state?: object } = {}) {
  const sent: [string, any][] = []
  let s: any = { playback: { ...none(), ...o.playback }, recording: none(), searching: false, searched: true, position: 0, total: 0, version: 1, ...o.state }
  const put = (chain: string, id: string, undo = false) => {
    const was = s[chain], p = list.find((x) => x.id === id), next = p ? { ...none(), ...p, loaded: true, delay: id === 'Linear EQ-1' ? 480 : 0, delayMs: id === 'Linear EQ-1' ? 10 : 0, load: 0.034 } : none()
    s = { ...s, [chain]: undo ? next : { ...next, undo: { id: was.id, name: was.name } } }
  }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any, status = 200) => route.fulfill({ status, json: d })
    if (path.startsWith('/api/plugins/') && route.request().method() === 'POST') {
      const what = path.slice(13), b = route.request().postDataJSON(); sent.push([what, b])
      if (what === 'use' && b.id === 'Refuses-1') return json({ ...s, error: 'Refuses is not used. It crashed in a test, so VSC does not load it.' }, 400)
      if (what === 'use') put(b.chain, b.id)
      if (what === 'undo') put(b.chain, s[b.chain].undo.id, true)
      if (what === 'switch') s = { ...s, [b.chain]: { ...s[b.chain], on: b.on } }
      if (what === 'channels') s = { ...s, [b.chain]: { ...s[b.chain], first: b.first, count: b.count } }
      return json(s)
    }
    if (route.request().method() === 'POST') return json({})
    if (path === '/api/plugins') return json(s)
    if (path === '/api/plugins/found') return json({ plugins: o.plugins ?? list, problems: [{ name: 'Old One', problem: 'It is made for Intel Macs only.' }, { name: 'Blocked', problem: 'macOS blocks it. If you trust it, enter this in Terminal, then search again: xattr -dr com.apple.quarantine "/x/Blocked.vst3"' }], instruments: 2, layouts: 3, twice: 1 })
    if (path === '/api/eq') return json({ global: [], channels: [[], []], numChannels: 2, preset: '' })
    if (path === '/api/eq/in') return json({ global: [], channels: [], numChannels: o.inputs ?? 1 })
    if (path === '/api/input-devices') return json({ devices: [{ name: 'Interface', uid: 'ifc', inputChannels: o.inputs ?? 1 }], current: 'ifc', active: true })
    if (path === '/api/output-devices') return json({ current: 'mon', devices: [{ uid: 'mon', name: 'Monitors', channels: 2 }] })
    if (path === '/api/routing/in') return json({ master: 1, inputs: [], outputs: [], numInputs: 0, numOutputs: 0, matrix: [] })
    return json({})
  })
  await page.goto('/')
  await expect(page.getByRole('list', { name: /^Signal chain/ })).toBeVisible()
  return { sent, state: () => s, change: (chain: string, c: object) => { s = { ...s, [chain]: { ...s[chain], ...c } } } }
}
const card = (page: Page) => page.getByRole('listitem').filter({ has: page.getByRole('button', { name: /^Plugin/ }) })
const openPart = (page: Page) => page.getByRole('button', { name: /^Plugin/ }).click()

test('choose one, open its window, switch it off, take it out, and bring it back', async ({ page }) => {
  const { sent } = await open(page)
  await expect(page.getByRole('list', { name: 'Signal chain' }).getByRole('button')).toHaveText([/^PluginNo plugin/, /^HeadphonesNo correction/, /^Output/])
  await expect(card(page).getByRole('switch')).toHaveCount(0)               // nothing to switch yet
  await openPart(page)
  expect(sent[0]).toEqual(['search', { again: false }])                      // new ones turn up by themselves
  await expect(page.getByRole('button', { name: 'Open window' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Remove plugin' })).toBeDisabled()
  await page.getByRole('button', { name: 'Linear EQ' }).click()
  await expect(card(page)).toContainText('Linear EQ')
  await expect(page.getByText('Delays the sound by 10 ms (480 samples), also while it is switched off. Uses 3 % of the time available per buffer.')).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Linear EQ' }).filter({ hasText: 'In use' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Open window' }).click()
  await expect.poll(() => sent.at(-1)).toEqual(['window', { chain: 'playback', show: true }])
  await card(page).getByRole('switch').uncheck()
  await expect.poll(() => sent.at(-1)).toEqual(['switch', { chain: 'playback', on: false }])
  await page.keyboard.press('b')
  await expect.poll(() => sent.at(-1)).toEqual(['switch', { chain: 'playback', on: true }])
  await page.getByRole('button', { name: 'Remove plugin' }).click()
  await expect(card(page)).toContainText('No plugin')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(card(page)).toContainText('Linear EQ')
  expect(sent.filter(([w]) => w === 'undo')).toEqual([['undo', { chain: 'playback' }]])
})

test('undo and B are about the EQ as long as that is open', async ({ page }) => {
  const { sent } = await open(page, { playback: { ...LIMITER, loaded: true, undo: { id: '', name: '' } } })
  await page.keyboard.press('b'); await page.keyboard.press('ControlOrMeta+z'); await page.waitForTimeout(150)
  expect(sent).toEqual([])
})

test('a plugin that does not work is said so, and the one in use stays', async ({ page }) => {
  await open(page, { playback: { ...LIMITER, loaded: true } })
  await openPart(page)
  await page.getByRole('button', { name: 'Refuses' }).click()
  await expect(page.getByRole('alert')).toContainText('Refuses is not used. It crashed in a test')
  await expect(card(page)).toContainText('Limiter')
  await page.getByRole('alert').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByText('What is not in the list').click()
  await expect(page.getByText('Old One: It is made for Intel Macs only.')).toBeVisible()
  await expect(page.getByText('2 instruments: they make sound')).toBeVisible()
})

test('one that was left out after a crash can be tried again', async ({ page }) => {
  const { sent } = await open(page, { playback: { ...LIMITER, loaded: false, problem: 'VSC ended while this plugin was starting, so it was left out this time.' } })
  await expect(card(page)).toContainText('not running')                      // seen without opening it
  await openPart(page)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(card(page)).not.toContainText('not running')
  expect(sent.at(-1)).toEqual(['use', { chain: 'playback', id: 'Limiter-1' }])
})

test('one that VSC switched off says why', async ({ page }) => {
  const e = await open(page, { playback: { ...LIMITER, loaded: true } })
  await openPart(page)
  e.change('playback', { on: false, problem: 'It returned something that is no sound, so VSC switched it off.' })
  await expect(page.getByRole('status').filter({ hasText: 'returned something that is no sound' })).toBeVisible()
  await expect(card(page)).toContainText('switched off')
  await expect(card(page).getByRole('switch')).not.toBeChecked()
})

test('the microphone has a plugin of its own, on the inputs you choose', async ({ page }) => {
  const { sent, state } = await open(page, { inputs: 4 })
  await page.getByRole('navigation').getByRole('button', { name: 'Microphone' }).click()
  await openPart(page)
  await page.getByRole('button', { name: 'Limiter' }).click()
  await expect(card(page)).toContainText('Limiter')
  const works = page.getByLabel('Works on')
  await expect(works.locator('option')).toHaveText(['inputs 1 and 2', 'inputs 3 and 4', 'input 1 only', 'input 2 only', 'input 3 only', 'input 4 only'])
  await works.selectOption({ label: 'input 3 only' })
  await expect.poll(() => sent.at(-1)).toEqual(['channels', { chain: 'recording', first: 3, count: 1 }])
  await expect(works).toHaveValue('3 1')
  expect(state().playback.id).toBe('')
  await page.getByRole('navigation').getByRole('button', { name: 'EQ', exact: true }).click()
  await expect(card(page)).toContainText('No plugin')
})

test('the list is sorted by maker, says what kind of plugin it is, and what is missing', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await open(page)
  await openPart(page)
  const rows = page.getByRole('list', { name: 'Your plugins' }).getByRole('listitem')
  await expect(rows).toHaveText(['Apple', /AUDelay.*Audio Unit/, 'Bad', /Refuses.*VST3/, 'Exact', /Linear EQ.*EQ · VST3/, 'Loud', /Limiter/, 'Waves', /Old \(s\)/])
  await expect(page.getByText('5 effects')).toBeVisible()                      // the one for a single channel is no use here
  await page.getByText('What is not in the list').click()
  await expect(page.getByText('1 Audio Unit that you also have as VST3.')).toBeVisible()
  await expect(page.getByText('4 versions for other numbers of channels')).toBeVisible()
  await expect(page.locator('code')).toHaveText('xattr -dr com.apple.quarantine "/x/Blocked.vst3"')
  await page.getByRole('button', { name: 'Copy' }).click()
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('xattr -dr com.apple.quarantine "/x/Blocked.vst3"')
  await page.getByRole('navigation').getByRole('button', { name: 'Microphone' }).click()
  await openPart(page)
  await expect(rows.filter({ hasText: 'Old (m)' })).toHaveCount(1)              // but it is for a microphone
})

test('without any plugin the list says so', async ({ page }) => {
  await open(page, { plugins: [] })
  await openPart(page)
  await expect(page.getByText('No effects found.')).toBeVisible()
})

test('blue is only what is on, also here', async ({ page }) => {
  await open(page)
  await openPart(page)
  const blue = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('main button, main input')].filter((b) => getComputedStyle(b).backgroundColor === 'rgb(124, 196, 255)').map((b) => b.getAttribute('aria-label')))
  await expect.poll(blue).toEqual([])
  await page.getByRole('button', { name: 'Limiter' }).click()
  await expect.poll(blue).toEqual(['Plugin on'])
  await card(page).getByRole('switch').uncheck()
  await expect.poll(blue).toEqual([])
})
