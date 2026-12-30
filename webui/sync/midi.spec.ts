import { expect, test, type Page } from '@playwright/test'
import { stage, startEngine } from '../pictures/stage'

// Faders moved by a MIDI device, on the real engine. The device is made up: see VSC_TEST_MIDI.
const SOON = 1500
const nav = (p: Page, v: string) => p.getByRole('navigation', { name: 'View' }).getByRole('button', { name: v, exact: true }).click()
const bar = (p: Page) => p.getByRole('region', { name: 'Assign faders' }), spot = (p: Page, n: string | RegExp) => p.getByRole('button', { name: typeof n === 'string' ? `Assign ${n}` : n })
const start = async (p: Page) => { await p.getByRole('button', { name: 'Settings' }).click(); await p.getByRole('button', { name: 'Assign faders' }).click(); await expect(bar(p)).toBeVisible() }
const field = (p: Page, n: string) => p.getByRole('textbox', { name: `${n} volume in dB` })
const band = (frequency: number, gainDb: number, type = 0) => ({ enabled: true, type, frequency, gainDb, q: 1 })

test('every fader in every view has a spot, exactly on top of it, and moves by what was assigned there', async ({ page }) => {
  test.setTimeout(120_000); await page.setViewportSize({ width: 1400, height: 1000 })
  const s = await stage(page)
  try {
    s.midi('+ desk|nanoKONTROL2'); await s.send('/api/eq/in', { global: [band(200, 2)], channels: [[band(300, 1)]] })
    await page.goto(s.base); await start(page)
    // Where the faders are, and the spots. A point of the EQ curve is the same as the fader below.
    const all = () => page.evaluate(() => {
      const at = (e: Element) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.right, r.bottom] }
      return { faders: [...document.querySelectorAll('main input[type=range], main .routing [role=slider]')].map(at), spots: [...document.querySelectorAll('main .midi')].map(at), names: [...document.querySelectorAll('main .midi')].map((e) => e.getAttribute('aria-label')) }
    })
    const seen = new Set<string>(); let tried = 0, to = ''
    const covered = async (what: string, least: number) => {
      await expect.poll(async () => { const { faders, spots } = await all(); return faders.length >= least && faders.every((f) => spots.filter((t) => t[0] <= f[0] + 1 && t[1] <= f[1] + 1 && t[2] >= f[2] - 1 && t[3] >= f[3] - 1).length === 1) && spots.length === faders.length }, { message: what }).toBe(true)
      const { names } = await all(); expect(new Set(names).size, what).toBe(names.length); names.forEach((n) => seen.add(n!))
      if (!what.startsWith('Apps,')) await moves(what)                                                         // apps are made up in the page here
    }
    // Each of them gets a control, and each control moves its fader and no other one.
    const values = () => page.evaluate(() => [...document.querySelectorAll('main input[type=range], main .routing [role=slider]')].map((e) => {
      const r = e.getBoundingClientRect(), spot = [...document.querySelectorAll<HTMLButtonElement>('main .midi')].find((t) => { const b = t.getBoundingClientRect(); return b.x <= r.x + 1 && b.y <= r.y + 1 && b.right >= r.right - 1 && b.bottom >= r.bottom - 1 })!
      return { name: spot.getAttribute('aria-label')!.replace(/, now .*/, ''), off: spot.disabled, value: e instanceof HTMLInputElement ? e.value : e.getAttribute('aria-valuetext') ?? e.getAttribute('aria-valuenow') }
    }))
    const moves = async (what: string) => {
      const faders = (await values()).filter((f) => !f.off), links: object[] = []
      for (const f of faders) {
        const asked = page.waitForResponse((r) => r.url().endsWith('/api/midi') && !!r.request().postDataJSON()?.learn)
        await page.getByRole('button', { name: new RegExp(`^${f.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(, now .*)?$`) }).click()
        links.push({ target: (await asked).request().postDataJSON().learn, label: f.name, device: 'nanoKONTROL2', deviceId: 'desk', channel: 2, number: links.length, kind: 'cc' })
      }
      expect(new Set(links.map((l: any) => l.target)).size, what).toBe(faders.length)
      await s.send('/api/midi', { learn: '', links, pickup: false })
      for (let i = 0; i < faders.length; ++i) {
        const before = await values(); s.midi(`> desk b1 ${i.toString(16).padStart(2, '0')} ${to}`)
        await expect.poll(async () => { const now = await values(); return now.filter((f, n) => f.value !== before[n].value).map((f) => f.name) }, { message: `${what}: ${faders[i].name}`, intervals: [20, 40, 80], timeout: 3000 }).toEqual([faders[i].name])
      }
      tried += faders.length; await s.send('/api/midi', { links: [] })
    }
    const views = async (mode: string, value: string) => {
      to = value
      await s.send('/api/listening', { mode }); await s.send('/api/eq', { global: [band(100, 3), band(12000, 0, 3)], channels: [[], [band(500, -2)]], on: true })
      if (mode !== 'headphones') await s.send('/api/eq/room', { global: [band(60, -4)], channels: [], on: true, label: '' })
      await nav(page, 'EQ'); await page.locator('main .chain').getByRole('button', { name: /^(Headphones|Loudspeaker)/ }).first().click(); await covered(`EQ, ${mode}`, 2)
      if (mode !== 'headphones') { await page.getByRole('button', { name: /^Room/ }).first().click(); await page.getByRole('tab', { name: 'Edit by hand' }).click(); await covered(`Room, ${mode}`, 1) }
      await nav(page, 'Routing'); await covered(`Routing, ${mode}`, 5)
      if (mode === 'multichannel') { await page.getByRole('tab', { name: /^Apps to/ }).click(); await covered('Apps to upmix', 6); to = '58'; await nav(page, 'Loudspeakers'); await covered('Loudspeakers', 4) }
      await nav(page, 'Apps'); await covered(`Apps, ${mode}`, 6)
      await nav(page, 'Microphone'); await page.getByRole('button', { name: /^Microphone EQ/ }).first().click(); await covered('Microphone EQ', 1)
      await page.getByRole('button', { name: /^Recording channels/ }).first().click(); await covered('Microphone routing', 9)
    }
    await views('headphones', '30'); await views('loudspeakers', '38'); await views('multichannel', '28')
    for (const n of ['Assign Spotify', 'Assign radio.example in Firefox', 'Assign Master', 'Assign Centre', 'Assign Upmix, centre', 'Assign Upmix, surround', 'Assign Crossover', 'Assign EQ, band 1', 'Assign Room EQ, band 1', 'Assign Microphone EQ, band 1', 'Assign Microphone: Master']) expect([...seen], n).toContain(n)
    expect(tried).toBeGreaterThan(90)
  } finally { await s.close() }
})

test('a fader is assigned by moving a control, waits for it, and both pages follow', async ({ browser }) => {
  const s = await startEngine(false), errors: string[] = []
  const open = async () => { const c = await browser.newContext(); await c.addInitScript(() => localStorage.setItem('vsc.tour', 'seen')); const p = await c.newPage(); p.on('pageerror', (e) => errors.push(e.message)); await p.goto(s.base); return p }
  try {
    const mac = await open(), phone = await open()
    await start(phone); await expect(bar(phone)).toContainText('No MIDI device is connected'); s.midi('+ desk|nanoKONTROL2'); await expect(bar(phone)).toContainText('Click a fader')
    await nav(phone, 'Routing'); await nav(mac, 'Routing'); const still = await bar(phone).getByRole('button', { name: 'Done' }).boundingBox()
    await spot(phone, 'Master').click(); await expect(bar(phone)).toContainText('Now move a fader or knob on your device for Master.')
    s.midi('> desk 90 24 64', '> desk 80 24 00'); await expect(bar(phone)).toContainText('That is a button.')
    await s.slide(7, 10, 60); await expect(bar(phone)).toContainText('CC 7 moves Master. Bring it to where the fader is'); await expect(spot(phone, 'Master, now CC 7')).toHaveText('CC 7')
    expect(await bar(phone).getByRole('button', { name: 'Done' }).boundingBox()).toEqual(still)                 // nothing moved under the pointer
    await expect(field(mac, 'Master')).toHaveValue('0.0'); await expect(mac.locator('.midi-in')).toHaveCount(1)     // it waits, and that is seen on the other page, too
    await s.slide(7, 60, 100); await expect(mac.locator('.midi-in')).toHaveCount(0, { timeout: SOON }); s.midi('> desk b0 07 50'); await expect.poll(() => field(mac, 'Master').inputValue(), { timeout: SOON }).toBe('-11.2'); await expect(bar(phone)).toContainText('Click the next fader.')

    // Undo, here for what was assigned.
    await bar(phone).getByRole('button', { name: 'Remove' }).click(); await expect(spot(phone, 'Master')).toBeVisible(); await expect(spot(phone, /now CC 7/)).toHaveCount(0)
    await bar(phone).getByRole('button', { name: 'Undo' }).click(); await expect(spot(phone, 'Master, now CC 7')).toBeVisible()
    await phone.keyboard.press('ControlOrMeta+z'); await expect(spot(phone, /now CC 7/)).toHaveCount(0); await expect(bar(phone).getByRole('button', { name: 'Undo' })).toBeDisabled()
    // Escape: first the fader that waits for a control, then all of it.
    await spot(phone, 'Output Left').click(); await phone.keyboard.press('Escape'); await expect(bar(phone)).toContainText('Click a fader'); await s.slide(9, 10, 60); await expect(spot(phone, /now CC/)).toHaveCount(0)
    await spot(phone, 'Output Left').click(); await s.slide(9, 90, 40); await expect(spot(phone, 'Output Left, now CC 9')).toBeVisible(); await phone.keyboard.press('Escape'); await expect(bar(phone)).toHaveCount(0)

    // What the device moved is a step for Undo in the page, as if it was another hand.
    await expect(phone.locator('.midi-in')).toHaveCount(1); await s.slide(9, 40, 97); await s.slide(9, 97, 70); await expect.poll(() => field(phone, 'Output Left').inputValue(), { timeout: SOON }).toBe('-18.6')
    await expect.poll(() => field(mac, 'Output Left').inputValue(), { timeout: SOON }).toBe('-18.6'); await mac.waitForTimeout(300); await mac.getByRole('button', { name: 'Undo', exact: true }).click(); await expect(field(phone, 'Output Left')).toHaveValue('0.0', { timeout: SOON })

    // Settings: all of them, and one that is not plugged in.
    await phone.getByRole('button', { name: 'Settings' }).click(); const list = phone.getByRole('list', { name: 'Assigned faders' }).getByRole('listitem')
    await expect(list).toHaveText(['Output LeftCC 9, nanoKONTROL2']); s.midi('- desk'); await expect(list).toHaveText(['Output LeftCC 9, nanoKONTROL2, not connected']); s.midi('+ desk|nanoKONTROL2'); await expect(phone.getByText('Connected: nanoKONTROL2')).toBeVisible()
    await phone.getByRole('checkbox', { name: 'Faders wait until' }).uncheck(); s.midi('> desk b0 09 14'); await expect(field(mac, 'Output Left')).toHaveValue('-55.3', { timeout: SOON })
    await list.getByRole('button', { name: 'Remove Output Left' }).click(); await expect(list).toHaveCount(0); await phone.getByRole('button', { name: 'Undo', exact: true }).first().click(); await expect(list).toHaveCount(1)
    expect(errors).toEqual([])
  } finally { await s.stop() }
})

test('the EQ and the loudspeakers follow while they are looked at, and the mark is on their scale', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vsc.tour', 'seen'))
  const s = await startEngine(false), says = () => page.locator('.plot').getByRole('slider', { name: /^Band 1\b/ }).getAttribute('aria-valuetext')
  try {
    s.midi('+ desk|nanoKONTROL2'); await s.send('/api/listening', { mode: 'multichannel' }); await s.send('/api/eq', { global: [band(1000, 6)], channels: [], on: true, label: 'Evening' })
    await page.goto(s.base); await start(page); await nav(page, 'EQ'); await spot(page, 'EQ, band 1').click(); await s.slide(20, 100, 70, 2); await bar(page).getByRole('button', { name: 'Done' }).click()
    await s.slide(20, 70, 90, 2); await expect.poll(says, { timeout: SOON }).toContain('+10.0 dB'); await page.waitForTimeout(300)
    await page.getByRole('button', { name: 'Undo', exact: true }).click(); await expect.poll(says, { timeout: SOON }).toContain('+6.0 dB')
    await expect(page.locator('.midi-at')).toHaveCount(1)                                                      // it was moved by something else, so it waits again

    await nav(page, 'Loudspeakers'); await start(page); await spot(page, 'Centre').click(); await s.slide(74, 10, 60, 2); await bar(page).getByRole('button', { name: 'Done' }).click()
    const level = page.locator('.slide', { hasText: 'Level' }), x = async (l: ReturnType<Page['locator']>) => { const b = (await l.boundingBox())!; return b.x + b.width / 2 }
    // 7 bits, 91: -3.1 dB. On this slider from -40 to +6 that is at 80 %.
    await s.slide(74, 60, 80, 2); s.midi('> desk b0 4a 5b'); const f = (await level.locator('input').boundingBox())!
    await expect.poll(async () => Math.round(100 * ((await x(level.locator('.midi-at'))) - f.x - 7) / (f.width - 14))).toBe(80)
    s.midi('> desk b0 4a 5f'); await expect(level.locator('.midi-at')).toHaveCount(0); s.midi('> desk b0 4a 5b'); await expect(level.locator('b')).toHaveText('-3.1 dB', { timeout: SOON })
  } finally { await s.stop() }
})
