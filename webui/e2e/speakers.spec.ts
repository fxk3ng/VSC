import { test, expect, type Page } from '@playwright/test'
import { patched } from '../src/useRouting'

// The loudspeakers in their three modes. The engine is made up here, with the same answers.
const ROLES = ['L', 'R', 'C', 'Sub', 'Ls', 'Rs', 'Lb', 'Rb', 'Tl', 'Tr', 'Tbl', 'Tbr', 'Tml', 'Tmr', 'Lw', 'Rw']
const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
async function open(page: Page, o: { outputs?: number; now?: string; state?: object; slow?: number; own?: Record<string, number[]>; view?: string; source?: object } = {}) {
  const sent: any[] = [], noises: any[] = [], routed: any[] = [], outputs = o.outputs ?? 8, own: Record<string, number[]> = { ...o.own }, trims: Record<number, any> = {}
  let u: any = { upmix: true, layout: '5', sub: false, centre: 1, surround: 1, even: false, crossover: 80, solo: null, delayMs: 10.67, speakers: ROLES.map((role) => ({ role, level: role === 'Sub' ? -10 : 0, phase: false, distance: 200, cut: -1 })), ...o.state }, now = o.now ?? 'multichannel'
  const many = () => now === 'multichannel', layout = () => (many() ? u.layout : '2'), plays = () => (many() ? outputs >= 2 : now === 'loudspeakers' && u.sub)
  const shape = () => { const l = layout(), b = ['L', 'R', l === '4' || l === '2' ? null : 'C', u.sub ? 'Sub' : null, ...(l === '3' || l === '2' ? [] : ['Ls', 'Rs']), ...(l[0] >= '7' ? ['Lb', 'Rb'] : []), ...(l[0] === '9' ? ['Lw', 'Rw'] : []), ...(l[1] ? ['Tl', 'Tr'] : []), ...(l[2] === '6' ? ['Tml', 'Tmr'] : []), ...(l[2] >= '4' ? ['Tbl', 'Tbr'] : [])]; while (b[b.length - 1] === null) b.pop(); return b }
  const bus = () => (plays() ? shape() : [])
  // As in ControlServer::wiredFor.
  const view = () => {
    const roles = shape().filter(Boolean) as string[], to: Record<string, number[]> = Object.fromEntries(roles.filter((r) => own[r]).map((r) => [r, own[r]])), left = roles.filter((r) => !own[r])
    const free = Array.from({ length: outputs }, (_, i) => i + 1).filter((c) => !Object.values(to).some((w) => w.includes(c))), shared = free.length < left.length
    for (const r of left) to[r] = !shared ? [free.shift()!] : r === 'C' ? [1, 2] : r === 'Sub' ? [] : /^L|Tl/.test(r) ? [1] : [2]
    const outs = Array.from({ length: Math.min(16, outputs) }, (_, i) => ({ channel: i + 1, plays: roles.filter((r) => to[r].includes(i + 1)) }))
    return { ...u, ...(u.even && u.upmix && many() ? { evenDb: 3.7 } : {}), mode: now, layout: layout(), outputs, shared, custom: Object.keys(own).length > 0, bus: bus(), outs: plays() ? outs : [], speakers: u.speakers.map((s: any) => ({ ...s, wires: to[s.role] ?? [], placed: outs.some((x) => x.plays[0] === s.role) })),
      subs: (to.Sub ?? []).map((channel) => ({ channel, level: 0, delay: 0, phase: false, back: false, ...trims[channel] })) }
  }
  // Nothing said about the source: without the upmix, films play as they are.
  const FILM = ['L', 'R', 'C', 'Sub', 'Ls', 'Rs', 'Lb', 'Rb'], source = () => { const mixes = many() && !u.upmix; return { format: 'auto', formats: ['5.1', '5.1.4'], order: 'smpte', orders: {}, channels: Array.from({ length: 16 }, (_, i) => (i < (mixes ? 8 : 2) ? FILM[i] : null)), even: true, mixes, to: shape(),
    mix: Array.from({ length: 16 }, (_, i) => shape().map((r) => (mixes && r && r === FILM[i] ? 0 : null))), own: {}, made: mixes ? [] : shape().filter((r) => r && !['L', 'R', 'Sub'].includes(r)), ...o.source } }
  const wide = () => bus().length || 2, kept = { device: 'ifc', deviceName: '', label: '' }, listening = () => ({ now, headphones: kept, loudspeakers: kept, multichannel: kept })
  const routing: any = { master: 1, inputs: strips(6), outputs: strips(16), numInputs: 6, matrix: Array.from({ length: 6 }, (_, i) => Array.from({ length: 8 }, (_, k) => i < 2 && i === k)) }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any, status = 200) => route.fulfill({ status, json: d })
    if (route.request().method() === 'POST') {
      const { speakers, subs, wires, ...b } = route.request().postDataJSON()
      if (path === '/api/speakers/noise') { noises.push(b); return json({}) }
      if (path === '/api/listening') { now = b.mode; return json({ device: 'ifc', preset: '', listening: listening(), eq: { global: [], channels: [], numChannels: 2 } }) }
      if (path === '/api/routing') { routed.push(patched(routing as any, route.request().postDataJSON())); Object.assign(routing, routed.at(-1)) }      // only what was moved is sent
      if (path !== '/api/speakers') return json({})
      sent.push(route.request().postDataJSON()); if (o.slow) await new Promise((r) => setTimeout(r, o.slow))
      if (b.sub && !many() && outputs < 3) return json({ ...view(), error: 'A subwoofer needs an output with at least three channels.' }, 400)
      Object.assign(u, b); if (!bus().includes(u.solo)) u.solo = null
      for (const s of speakers ?? []) Object.assign(u.speakers.find((x: any) => x.role === s.role), s)
      for (const s of subs ?? []) trims[s.channel] = { ...trims[s.channel], ...s }
      if (wires) Object.assign(own, wires); else if (wires === null) for (const r in own) delete own[r]
      return json(view())
    }
    if (path === '/api/speakers') return json(view())
    if (path === '/api/source') return json(source())
    if (path === '/api/eq') return json({ global: [], channels: Array.from({ length: 8 }, () => []), numChannels: plays() ? view().outs.length : 2, preset: '' })
    if (path === '/api/meters') return json({ inputs: [], outputs: [0.5, 0.5], signals: [0.5, 0.5, 0.5, 0, 0.1, 0.1, 0, 0] })
    if (path === '/api/routing') return json({ ...routing, numOutputs: wide() })
    if (path === '/api/output-profile') return json({ device: 'ifc', preset: '', bus: bus(), outs: view().outs, listening: listening() })
    if (path === '/api/output-devices') return json({ current: 'ifc', devices: [{ uid: 'ifc', name: 'Interface', channels: outputs, channelNames: ['Main L', 'Main R', '3'] }] })
    return json({})
  })
  await page.goto('/')
  await view_(page, o.view ?? 'Loudspeakers')
  return { sent, noises, routed, state: () => view(), change: (c: object) => Object.assign(u, c), switch: (m: string) => { now = m } }
}
const nav = (page: Page) => page.getByRole('navigation', { name: 'View' }).getByRole('button')
const view_ = (page: Page, name: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true }).click()
const mode = (page: Page, name: string) => page.getByRole('group', { name: 'Listen with' }).getByRole('button', { name, exact: true })
const around = (page: Page) => page.getByRole('group', { name: 'The loudspeakers from above' })
const layout = (page: Page, name: string) => page.getByRole('group', { name: 'Layout', exact: true }).getByRole('button', { name, exact: true })
const undo = (page: Page) => page.getByRole('button', { name: 'Undo' })

test('each mode has what it has a use for, and nothing else', async ({ page }) => {
  const e = await open(page, { now: 'headphones', view: 'Routing' })
  await expect(nav(page)).toHaveText(['EQ', 'Routing', 'Apps', 'Microphone'])
  await expect(page.getByRole('slider', { name: 'Output Right volume' })).toBeVisible()
  await mode(page, '2.0 / 2.1').click()
  await expect(nav(page)).toHaveText(['EQ', 'Routing', 'Apps', 'Microphone', 'Loudspeakers', 'Measure'])
  await view_(page, 'Loudspeakers')
  await expect(layout(page, '2.0')).toHaveAttribute('aria-pressed', 'true'); await expect(page.getByRole('switch', { name: 'Upmix on' })).toHaveCount(0); await expect(page.getByLabel('Distance in cm')).toHaveCount(0)
  await mode(page, 'Multichannel').click()
  await expect(page.getByRole('switch', { name: 'Upmix on' })).toBeChecked(); await expect(layout(page, '5.0')).toHaveAttribute('aria-pressed', 'true')

  // From here to the headphones: there is no such view any more, so it is the first one. Back again, it is where it was.
  await mode(page, 'Headphones').click()
  await expect(nav(page)).toHaveCount(4); await expect(page.getByRole('list', { name: 'Signal chain' })).toBeVisible()
  e.switch('multichannel'); await expect(page.getByRole('switch', { name: 'Upmix on' })).toBeVisible()
})

test('2.1: the subwoofer, its crossover, and one crossover of its own', async ({ page }) => {
  const e = await open(page, { now: 'loudspeakers', outputs: 4 }), of = (r: string) => e.state().speakers.find((s: any) => s.role === r)
  await layout(page, '2.1').click(); await expect.poll(() => e.sent).toEqual([{ sub: true }])
  await expect(around(page).getByRole('button')).toHaveCount(3); await expect(page.getByText('Bass goes to the subwoofer.')).toBeVisible()
  await page.getByRole('slider', { name: 'Crossover' }).focus(); await page.keyboard.press('ArrowRight'); await expect.poll(() => e.state().crossover).toBe(85)
  const own = page.getByLabel('Crossover of this loudspeaker')
  await expect(own.locator('option:checked')).toHaveText('Common crossover, 85 Hz')
  await own.selectOption('120'); await expect.poll(() => of('L').cut).toBe(120); await own.selectOption('0'); await expect.poll(() => of('L').cut).toBe(0)
  await undo(page).click(); await expect.poll(() => of('L').cut).toBe(-1)
  await undo(page).click(); await undo(page).click(); await expect.poll(() => e.state().sub).toBe(false); await expect(undo(page)).toBeDisabled()
})

test('2.1 needs a third channel: refused, with the reason', async ({ page }) => {
  await open(page, { now: 'loudspeakers', outputs: 2 })
  await layout(page, '2.1').click()
  await expect(page.getByRole('alert')).toContainText('at least three channels'); await expect(layout(page, '2.0')).toHaveAttribute('aria-pressed', 'true')
})

test('several subwoofers: each has its channel, level, delay and phase', async ({ page }) => {
  const e = await open(page, { state: { sub: true } }), sub = (n: number) => page.getByRole('group', { name: `Subwoofer ${n}`, exact: true })
  await around(page).getByRole('button', { name: 'Subwoofer' }).click(); await expect(sub(1).getByRole('combobox')).toHaveValue('4')
  await page.getByRole('button', { name: 'Add subwoofer' }).click(); await expect.poll(() => e.state().subs.map((s: any) => s.channel)).toEqual([4, 7])
  await expect(page.getByText('Bass goes to the subwoofers.')).toBeVisible(); await expect(around(page).getByRole('button', { name: 'Subwoofer' })).toContainText('4+7')
  await sub(2).getByLabel('Level of subwoofer 2 in dB').fill('-3.5'); await sub(2).getByLabel('Delay of subwoofer 2 in ms').fill('12.4')
  await sub(2).getByRole('button', { name: 'Subwoofer 2 phase inverted' }).click(); await sub(2).getByRole('button', { name: 'Subwoofer 2 at the back wall' }).click()
  await expect.poll(() => e.state().subs[1]).toEqual({ channel: 7, level: -3.5, delay: 12.4, phase: true, back: true })
  expect(e.state().subs[0]).toMatchObject({ level: 0, delay: 0, phase: false })
  await sub(2).getByRole('button', { name: 'Noise from subwoofer 2' }).click(); await expect.poll(() => e.noises).toEqual([{ role: 'Sub', channel: 7 }])
  await sub(2).getByRole('combobox').selectOption('8'); await expect.poll(() => e.state().subs.map((s: any) => s.channel)).toEqual([4, 8])
  await sub(1).getByRole('button', { name: 'Remove subwoofer 1' }).click(); await expect.poll(() => e.state().subs.map((s: any) => s.channel)).toEqual([8])
  await undo(page).click(); await undo(page).click(); await undo(page).click()
  await expect.poll(() => e.state().subs[1]).toEqual({ channel: 7, level: -3.5, delay: 12.4, phase: true, back: false })
})

test('without the upmix the channels of the apps play as they are', async ({ page }) => {
  const e = await open(page)
  await page.getByRole('switch', { name: 'Upmix on' }).uncheck(); await expect.poll(() => e.sent).toEqual([{ upmix: false }])
  await expect(page.getByRole('slider', { name: 'Centre' })).toBeDisabled(); await expect(page.getByRole('slider', { name: 'Surround' })).toBeDisabled()
  await expect(page.getByText('Every loudspeaker plays its own bass.')).toBeVisible(); await expect(page.getByRole('button', { name: 'Solo' })).toBeEnabled()
  await page.keyboard.press('Tab'); await page.keyboard.press('b'); await expect(page.getByRole('switch', { name: 'Upmix on' })).toBeChecked()
  await expect(undo(page)).toBeDisabled()                                                                                    // the switch is its own way back
  await page.keyboard.press('b'); await expect(page.getByRole('switch', { name: 'Upmix on' })).not.toBeChecked()

  // Routing shows it, but there is nothing to change: every channel has its loudspeaker.
  await view_(page, 'Routing'); await expect(page.getByRole('tab')).toHaveText(['Signals to outputs', 'Apps to signals'])
  await page.getByRole('tab', { name: 'Apps to signals' }).click()
  await expect(page.locator('[data-wire]')).toHaveCount(5); await expect(page.locator('[data-wire="4-3"]')).toHaveCount(1)   // source 5: the left surround
  await expect(page.getByRole('button', { name: /^Connect source/ })).toHaveCount(0)
  await page.getByRole('slider', { name: 'Source 3 volume' }).focus(); await page.keyboard.press('ArrowDown'); await expect.poll(() => e.routed.at(-1)?.inputs[2].gain).toBeCloseTo(0.891, 2)
  expect(e.routed.at(-1).matrix[4]).toEqual(Array(8).fill(false))                                                            // the wires of the upmix stay as they are
})

test('the upmix as loud as stereo: what it adds, undo, and when the volume is too high', async ({ page }) => {
  const e = await open(page), even = page.getByRole('checkbox', { name: 'As loud as stereo' }), below = page.getByRole('heading', { name: 'Bass' }), at = await below.boundingBox()
  await expect(even).not.toBeChecked(); await expect(page.getByText('+3.7 dB')).toHaveCount(0)
  await even.check(); await expect.poll(() => e.sent).toEqual([{ even: true }]); await expect(page.getByText('+3.7 dB')).toBeVisible()
  const limit = (reductionDb: number) => page.route('**/api/feedback', (r) => r.fulfill({ json: { enabled: true, active: false, frequency: 0, reductionDb } })), warned = page.getByText('Lower the volume a little.')
  await expect(warned).toHaveCount(0); await limit(-2.4); await expect(warned).toBeVisible(); expect(await below.boundingBox()).toEqual(at)                  // nothing moves
  await page.getByRole('switch', { name: 'Upmix on' }).uncheck(); await expect(even).toBeDisabled(); await expect(warned).toHaveCount(0); await expect(page.getByText('+3.7 dB')).toHaveCount(0)
  await page.getByRole('switch', { name: 'Upmix on' }).check(); await expect(even).toBeChecked(); await undo(page).click(); await expect(even).not.toBeChecked(); await expect.poll(() => e.state().even).toBe(false); await expect(warned).toHaveCount(0)
})

test('every format can be chosen, and the drawing shows its loudspeakers', async ({ page }) => {
  const e = await open(page)
  await expect(around(page).getByRole('button')).toHaveCount(5)
  for (const [name, n] of [['3.0', 3], ['4.0', 4], ['7.0', 7], ['5.0.2', 7]] as const) { await layout(page, name).click(); await expect(around(page).getByRole('button')).toHaveCount(n) }
  await page.getByRole('button', { name: 'Subwoofer', exact: true }).first().click()
  for (const [name, n] of [['3.1', 4], ['4.1', 5], ['5.1', 6], ['7.1', 8], ['5.1.4', 10], ['7.1.2', 10], ['7.1.4', 12], ['9.1.4', 14], ['5.1.2', 8]] as const) { await layout(page, name).click(); await expect(around(page).getByRole('button')).toHaveCount(n); await expect(layout(page, name)).toHaveAttribute('aria-pressed', 'true') }
  expect(e.state()).toMatchObject({ layout: '5+2', sub: true }); await layout(page, '9.1.6').click(); await expect(around(page).getByRole('button')).toHaveCount(16)
  // All at the same moment: the answer of the engine can bring a line of text above them.
  await expect.poll(() => around(page).getByRole('button').evaluateAll((all) => { const boxes = all.map((b) => b.getBoundingClientRect()); return boxes.some((a) => boxes.some((b) => a !== b && a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom)) })).toBe(false)
})

test('one loudspeaker: channel, level, distance, solo and noise', async ({ page }) => {
  const e = await open(page), of = (r: string) => e.state().speakers.find((s: any) => s.role === r)
  await around(page).getByRole('button', { name: 'Surround left' }).click()
  await expect(page.getByRole('heading', { name: 'Surround left' })).toBeVisible()
  await page.getByRole('button', { name: 'Noise' }).click(); await expect.poll(() => e.noises).toEqual([{ role: 'Ls' }])
  await page.getByRole('button', { name: 'Solo' }).click(); await expect(page.getByRole('button', { name: 'Solo' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Solo' }).click(); await expect.poll(() => e.state().solo).toBe(null)
  await expect(page.getByRole('combobox', { name: 'Channel' }).locator('option').nth(1)).toHaveText('1: Main L')
  await page.getByRole('combobox', { name: 'Channel' }).selectOption('3')
  await expect(around(page).getByRole('button', { name: 'Centre' })).toContainText('4')                                      // they swapped
  await expect(around(page).getByRole('button', { name: 'Surround left' })).toContainText('3')
  await page.getByLabel('Distance in cm').fill('150'); await page.getByLabel('Level').focus(); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft')
  await expect.poll(() => of('Ls')).toEqual({ role: 'Ls', wires: [3], level: -1, phase: false, distance: 150, cut: -1, placed: true })
  for (let i = 0; i < 8 && await undo(page).isEnabled(); i++) await undo(page).click()
  await expect.poll(() => [of('Ls'), of('C').wires, e.state().custom]).toEqual([{ role: 'Ls', wires: [4], level: 0, phase: false, distance: 200, cut: -1, placed: true }, [3], false])
})

test('channel check: a click plays a noise from that loudspeaker, and says where it is connected', async ({ page }) => {
  const e = await open(page, { own: { Rs: [] } }), one = (n: string) => around(page).getByRole('button', { name: n, exact: true }), says = page.locator('.check').getByRole('status'), check = page.getByRole('button', { name: 'Channel check' })
  await one('Right').click(); await expect(page.getByRole('heading', { name: 'Right' })).toBeVisible(); await page.waitForTimeout(100); expect(e.noises).toEqual([])      // not without being asked to
  const at = async () => [await one('Centre').boundingBox(), await check.boundingBox()], before = await at()
  await check.click(); await expect(check).toHaveAttribute('aria-pressed', 'true'); await expect(says).toHaveText('Click a loudspeaker to hear it.')
  await one('Left').click(); await expect.poll(() => e.noises).toEqual([{ role: 'L' }]); await expect(says).toHaveText('Left: channel 1 (Main L)')
  await expect(one('Left')).toHaveClass(/alone/); await expect(page.getByRole('heading', { name: 'Left' })).toBeVisible()
  await one('Centre').click(); await expect(one('Centre')).toHaveClass(/alone/); await expect(one('Left')).toHaveClass(/quiet/); await expect(says).toHaveText('Centre: channel 3')
  await expect(one('Centre')).not.toHaveClass(/alone/, { timeout: 2000 }); await expect(one('Left')).not.toHaveClass(/quiet/)              // until the noise is over
  await one('Centre').click(); await expect.poll(() => e.noises.length).toBe(3)                                                            // again
  await one('Surround right').click(); await expect(says).toHaveText('Surround right is not connected.'); await page.waitForTimeout(100); expect(e.noises.length).toBe(3)
  expect(await at()).toEqual(before)                                                                                                       // nothing moves
  await check.click(); await one('Left').click(); await page.waitForTimeout(100); expect(e.noises.length).toBe(3)
})

test('channel check with two loudspeakers', async ({ page }) => {
  const e = await open(page, { now: 'loudspeakers', outputs: 2 }), says = page.locator('.check').getByRole('status')
  await page.getByRole('button', { name: 'Channel check' }).click(); await around(page).getByRole('button', { name: 'Right' }).click()
  await expect.poll(() => e.noises).toEqual([{ role: 'R' }]); await expect(says).toHaveText('Right: channel 2 (Main R)')
})

test('a slider that is dragged is one step back, and only the last value counts', async ({ page }) => {
  const e = await open(page, { slow: 60 }), centre = page.getByRole('slider', { name: 'Centre' }), b = (await centre.boundingBox())!
  await page.mouse.move(b.x + b.width - 8, b.y + b.height / 2); await page.mouse.down()
  for (let i = 1; i <= 30; i++) await page.mouse.move(b.x + b.width - 8 - i * 3, b.y + b.height / 2)
  await page.mouse.up()
  const v = +(await centre.inputValue()); expect(v).toBeLessThan(90)
  await expect.poll(() => Math.round(e.state().centre * 100)).toBe(v)
  expect(e.sent.length).toBeLessThan(20)
  await expect(centre).toHaveValue(String(v))
  await page.keyboard.press('Meta+z'); await expect(centre).toHaveValue('100'); await expect.poll(() => e.state().centre).toBe(1)
  await expect(undo(page)).toBeDisabled()
})

test('too few channels: the signals share them, and all of them can be seen and heard', async ({ page }) => {
  const e = await open(page, { outputs: 2, state: { sub: true } }), of = (r: string) => e.state().speakers.find((s: any) => s.role === r)
  await expect(page.getByText('5.1 has 6 signals. Interface has 2 channels, so they share them: that sounds like the original.')).toBeVisible(); await expect(page.getByText('The subwoofer is not connected, so bass stays in left and right.')).toBeVisible()
  await expect(around(page).getByRole('button', { name: 'Centre' })).toContainText('1+2')
  await expect.poll(() => around(page).locator('[data-m=Ls]').evaluate((x) => (x as HTMLElement).style.transform)).not.toBe('scaleX(0.000)')
  await page.getByRole('button', { name: 'Solo' }).click(); await expect.poll(() => e.state().solo).toBe('C')
  await around(page).getByRole('button', { name: 'Subwoofer' }).click()
  await expect(page.getByRole('button', { name: 'Noise' })).toBeDisabled()                                                  // it is not connected
  await page.getByRole('button', { name: 'Add subwoofer' }).isDisabled(); await view_(page, 'Routing'); await page.getByRole('button', { name: 'Connect Subwoofer' }).focus(); await page.keyboard.press('Enter'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Enter'); await expect.poll(() => of('Sub').wires).toEqual([2]); await view_(page, 'Loudspeakers')
  await expect(page.getByText('Bass goes to the subwoofer.')).toBeVisible(); expect(of('C').wires).toEqual([1, 2]); expect(of('Rs').wires).toEqual([2])                                                // the others stay
  await expect(page.getByRole('button', { name: 'Noise' })).toBeEnabled(); await expect(page.getByLabel('Distance in cm')).toBeDisabled()
})

test('Routing: every signal, its solo, and wires to any output', async ({ page }) => {
  const e = await open(page, { outputs: 2, state: { on: true } }), wires = () => Object.fromEntries(e.state().speakers.filter((s: any) => e.state().bus.includes(s.role)).map((s: any) => [s.role, s.wires.join()])), of = (r: string) => e.state().speakers.find((s: any) => s.role === r)
  await page.getByRole('button', { name: 'Show in Routing' }).click()
  await expect(page.getByRole('tab', { name: 'Upmix to outputs' })).toHaveAttribute('aria-selected', 'true')
  for (const n of ['Left', 'Right', 'Centre', 'Surround left', 'Surround right']) await expect(page.getByRole('slider', { name: `${n} volume`, exact: true })).toBeVisible()
  await expect(page.locator('[data-wire]')).toHaveCount(6)
  await expect.poll(() => page.locator("[data-m='i3']").evaluate((l) => +l.getAttribute('y1')!)).toBeLessThan(240)          // the level of a surround

  await page.getByRole('switch', { name: 'Surround left solo' }).click(); await expect.poll(() => e.state().solo).toBe('Ls')
  await expect(page.getByRole('switch', { name: 'Surround left solo' })).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('switch', { name: 'Centre solo' }).click(); await expect.poll(() => e.state().solo).toBe('C')
  await page.getByRole('switch', { name: 'Centre solo' }).click(); await expect.poll(() => e.state().solo).toBe(null)

  // The surround also to the right, the centre no longer to the left.
  await page.getByRole('button', { name: 'Connect Surround left' }).focus()
  await page.keyboard.press('Enter'); await page.keyboard.press('ArrowRight')
  await expect(page.getByText('Surround left to Right: not connected.')).toBeAttached()
  await page.keyboard.press('Enter'); await expect.poll(wires).toEqual({ L: '1', R: '2', C: '1,2', Ls: '1,2', Rs: '2' }); await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Connect Centre' }).focus(); await page.keyboard.press('Enter'); await page.keyboard.press('Enter')
  await expect.poll(wires).toEqual({ L: '1', R: '2', C: '2', Ls: '1,2', Rs: '2' })
  await page.keyboard.press('Escape')

  await page.getByRole('slider', { name: 'Centre volume', exact: true }).focus(); await page.keyboard.press('ArrowDown'); await expect.poll(() => of('C').level).toBe(-1)
  await page.getByRole('switch', { name: 'Centre phase inverted' }).click(); await expect.poll(() => of('C').phase).toBe(true)
  await page.getByRole('textbox', { name: 'Right volume in dB', exact: true }).fill('-inf'); await page.keyboard.press('Enter'); await expect.poll(() => of('R').level).toBe(-60)
  await expect(page.getByRole('slider', { name: 'Right volume', exact: true })).toHaveAttribute('aria-valuetext', 'off')
  await page.getByRole('slider', { name: 'Output Left volume' }).focus(); await page.keyboard.press('ArrowDown')
  await expect.poll(() => e.routed.at(-1)?.outputs[0].gain).toBeCloseTo(0.891, 2)

  // All of it one by one back again.
  const back = undo(page)
  await back.click(); await expect.poll(() => e.routed.at(-1).outputs[0].gain).toBe(1)
  await back.click(); await expect.poll(() => of('R').level).toBe(0)
  await back.click(); await back.click(); await expect.poll(() => [of('C').phase, of('C').level]).toEqual([false, 0])
  await back.click(); await expect.poll(() => of('C').wires).toEqual([1, 2])
  await back.click(); await expect.poll(() => e.state().custom).toBe(false); await expect(back).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Reset wires' })).toBeDisabled()
})

test('Routing: a line pulled with the mouse, and all wires reset', async ({ page }) => {
  const e = await open(page), of = (r: string) => e.state().speakers.find((s: any) => s.role === r)
  await view_(page, 'Routing'); const mid = async (l: ReturnType<Page['locator']>) => { const b = (await l.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const }
  await expect(page.locator('[data-wire]')).toHaveCount(5)
  const to = await mid(page.getByRole('switch', { name: 'Output 8 phase inverted' }))
  await page.mouse.move(...await mid(page.getByRole('button', { name: 'Connect Centre' }))); await page.mouse.down(); await page.mouse.move(to[0], to[1] - 26, { steps: 5 }); await page.mouse.up()
  await expect.poll(() => of('C').wires).toEqual([3, 8]); await expect(page.locator('[data-wire]')).toHaveCount(6)
  await page.getByRole('button', { name: 'Reset wires' }).click(); await expect.poll(() => of('C').wires).toEqual([3]); await expect(page.locator('[data-wire]')).toHaveCount(5)
  await page.getByRole('button', { name: 'Undo' }).click(); await expect.poll(() => of('C').wires).toEqual([3, 8])
})

test('Routing: all wires at once, for the signals and for what goes into them', async ({ page }) => {
  const e = await open(page, { state: { sub: true, layout: '7' } }), wires = () => Object.fromEntries(e.state().speakers.filter((s: any) => e.state().bus.includes(s.role)).map((s: any) => [s.role, s.wires.join()])), button = (name: string) => page.getByRole('group', { name: 'All wires' }).getByRole('button', { name })
  const each = { L: '1', R: '2', C: '3', Sub: '4', Ls: '5', Rs: '6', Lb: '7', Rb: '8' }
  await view_(page, 'Routing'); await expect(button('1:1')).toHaveAttribute('aria-pressed', 'true'); expect(wires()).toEqual(each)
  await button('All to L/R').click(); await expect.poll(wires).toEqual({ L: '1', R: '2', C: '1,2', Sub: '', Ls: '1', Rs: '2', Lb: '1', Rb: '2' }); expect(e.sent).toHaveLength(1)
  await button('1:1').click(); await expect.poll(wires).toEqual(each)
  await undo(page).click(); await expect.poll(() => wires().Ls).toBe('1'); await undo(page).click(); await expect.poll(wires).toEqual(each); await expect.poll(() => e.state().custom).toBe(false)

  await page.getByRole('tab', { name: 'Apps to upmix' }).click(); const into = () => e.routed.at(-1)?.matrix.map((r: boolean[]) => r.map((on, o) => (on ? o + 1 : '')).join('')).join()
  await button('1:1').click(); await expect.poll(into).toBe('1,2,3,4,5,6'); await button('All to L/R').click(); await expect.poll(into).toBe('1,2,12,,1,2')
  await undo(page).click(); await expect.poll(into).toBe('1,2,3,4,5,6')
  await view_(page, 'Loudspeakers'); await page.getByRole('switch', { name: 'Upmix on' }).uncheck(); await view_(page, 'Routing'); await page.getByRole('tab', { name: 'Apps to signals' }).click()
  await expect(button('1:1')).toBeDisabled(); await expect(button('All to L/R')).toBeDisabled()                                // each channel has its loudspeaker there
})

test('Routing: only Multichannel has more to bring to left and right', async ({ page }) => {
  const e = await open(page, { now: 'loudspeakers', outputs: 4, state: { sub: true }, view: 'Routing' }), all = page.getByRole('group', { name: 'All wires' })
  await expect(page.getByRole('tab', { name: 'Signals to outputs' })).toBeVisible(); await expect(all.getByRole('button')).toHaveText(['1:1']); expect(e.sent).toHaveLength(0)
  await page.getByRole('tab', { name: 'Apps to signals' }).click(); await expect(all.getByRole('button')).toHaveText(['1:1'])
})

test('Routing: 1:1 needs an output for each signal', async ({ page }) => {
  await open(page, { outputs: 2, view: 'Routing' }); const all = page.getByRole('group', { name: 'All wires' })
  await expect(all.getByRole('button', { name: '1:1' })).toBeDisabled(); await expect(all.getByRole('button', { name: 'All to L/R' })).toHaveAttribute('aria-pressed', 'true')
})

test('Routing: what goes into the upmix has its own place', async ({ page }) => {
  const e = await open(page)
  await view_(page, 'Routing'); await page.getByRole('tab', { name: 'Apps to upmix' }).click()
  await expect(page.getByRole('slider', { name: 'Source 3 volume' })).toBeVisible(); await expect(page.getByRole('slider', { name: /Output|Master/ })).toHaveCount(0)
  await page.getByRole('button', { name: 'Connect source 3' }).focus(); await page.keyboard.press('Enter')
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight')
  await expect(page.getByText('Source 3 to Surround left: not connected.')).toBeAttached(); await page.keyboard.press('Enter')
  await expect.poll(() => e.routed.at(-1)?.matrix[2]).toEqual([false, false, false, false, true, false, false, false])        // there is no subwoofer in between
  await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Undo' }).click(); await expect.poll(() => e.routed.at(-1)?.matrix[2][4]).toBe(false)
})

test('EQ and Routing name the loudspeakers, also when it was switched elsewhere', async ({ page }) => {
  const e = await open(page, { now: 'loudspeakers', view: 'EQ' })
  const channels = page.getByRole('group', { name: 'Channels to edit' })
  await expect(channels.getByRole('button')).toHaveText(['All channels', 'Left', 'Right'])
  e.switch('multichannel')
  await expect(channels.getByRole('button')).toHaveText(['All channels', 'Out 1 · Left', 'Out 2 · Right', 'Out 3 · Centre', 'Out 4 · Surround left', 'Out 5 · Surround right'])
  await expect(page.getByRole('list', { name: 'Signal chain' })).toContainText('Interface, 5.0')
  await view_(page, 'Routing'); await expect(page.getByRole('slider', { name: 'Surround left volume' })).toBeVisible()
  e.switch('loudspeakers'); await expect(page.getByRole('slider', { name: 'Output Right' })).toBeVisible()
})

// What the source has is not made. The numbers are those of the engine (see sync/).
test('a source with a format: what the upmix adds, and how loud', async ({ page }) => {
  const mix = Array.from({ length: 16 }, () => Array(10).fill(null)); ['L', 'R', 'C', 'Sub', 'Ls', 'Rs'].forEach((_, i) => { mix[i][i] = 0 })
  const source = { format: '5.1', orders: { smpte: ['L', 'R', 'C', 'Sub', 'Ls', 'Rs'] }, channels: ['L', 'R', 'C', 'Sub', 'Ls', 'Rs', ...Array(10).fill(null)], mixes: true, mix, made: ['Tl', 'Tr', 'Tbl', 'Tbr'], evenDb: 1.2 }
  const e = await open(page, { outputs: 12, state: { layout: '5+4', sub: true, even: true }, source })
  await expect(page.getByRole('checkbox', { name: 'As loud as 5.1' })).toBeChecked(); await expect(page.getByText('Adds what 5.1 does not have: Tl, Tr, Tbl, Tbr.')).toBeVisible()
  await expect(page.getByRole('slider', { name: 'Centre' })).toBeDisabled(); await expect(page.getByRole('slider', { name: 'Surround' })).toBeEnabled()      // there is a centre already
  await page.getByRole('switch', { name: 'Upmix on' }).uncheck(); await expect(page.getByText('5.1 is mixed to these loudspeakers.')).toBeVisible(); await expect(page.getByRole('checkbox', { name: 'As loud as 5.1' })).toBeEnabled()
  await view_(page, 'Routing'); await page.getByRole('tab', { name: 'Apps to signals' }).click(); await expect(page.locator('[data-wire]')).toHaveCount(6)
  await page.route('**/api/feedback', (r) => r.fulfill({ json: { enabled: true, active: false, frequency: 0, reductionDb: -3 } })); await expect(page.getByText('Lower the volume a little.')).toBeVisible()
  for (const name of ['1:1', 'All to L/R']) await expect(page.getByRole('button', { name, exact: true })).toBeDisabled()
  expect(e.routed).toEqual([])
})
