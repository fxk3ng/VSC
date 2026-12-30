import { test, expect, type Page } from '@playwright/test'
import { patched } from '../src/useRouting'

const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
// posted: what the engine has after each change. Only what was moved is sent.
async function openRouting(page: Page, posted: any[], n = 4) {
  let now: any = { master: 1, inputs: strips(n), outputs: strips(2), numInputs: n, numOutputs: 2, matrix: Array.from({ length: n }, (_, i) => [i === 0, i === 1]) }
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') {
      if (path === '/api/routing') { posted.push(now = patched(now, route.request().postDataJSON())); return route.fulfill({ json: now }) }
      return route.fulfill({ json: {} })
    }
    if (path === '/api/routing') return route.fulfill({ json: now })
    if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2 } })
    return route.fulfill({ json: {} })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Routing', exact: true }).click()
}

test.describe('Routing', () => {
  test('connects and disconnects by keyboard', async ({ page }) => {
    const posted: any[] = []
    await openRouting(page, posted)
    await page.getByRole('button', { name: 'Connect source 3' }).focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('ArrowRight')
    await expect(page.getByText('Source 3 to Right: not connected.')).toBeAttached()
    await page.keyboard.press('Enter')
    await expect.poll(() => posted.at(-1)?.matrix[2]).toEqual([false, true])
    await page.keyboard.press('Enter')
    await expect.poll(() => posted.at(-1)?.matrix[2]).toEqual([false, false])
  })

  test('connects by mouse, and pulling a line away disconnects it', async ({ page }) => {
    const posted: any[] = []
    await openRouting(page, posted)
    const mid = async (l: ReturnType<Page['locator']>) => { const b = (await l.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const }
    const left = await mid(page.getByRole('switch', { name: 'Output Left phase inverted' }))
    await page.mouse.move(...await mid(page.getByRole('button', { name: 'Connect source 4' })))
    await page.mouse.down()
    await page.mouse.move(left[0], left[1] - 26, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => posted.at(-1)?.matrix[3]).toEqual([true, false])

    // Grab the line in its middle and let go over nothing.
    const at = await page.locator('[data-wire="3-0"]').evaluate((p: SVGPathElement) => {
      const q = p.getPointAtLength(p.getTotalLength() / 2), r = p.ownerSVGElement!.getBoundingClientRect()
      return [q.x + r.left, q.y + r.top] as const
    })
    await page.mouse.move(...at)
    await page.mouse.down()
    await page.mouse.move(at[0], at[1] - 40, { steps: 3 })
    await page.mouse.up()
    await expect.poll(() => posted.at(-1)?.matrix[3]).toEqual([false, false])
  })

  test('all wires at once: 1:1, and back. In stereo there is nothing to bring to left and right', async ({ page }) => {
    const posted: any[] = [], button = (name: string) => page.getByRole('group', { name: 'All wires' }).getByRole('button', { name }), last = () => posted.at(-1)?.matrix.map((r: boolean[]) => (r[0] ? 'L' : '') + (r[1] ? 'R' : '')).join(), undo = page.getByRole('button', { name: 'Undo' })
    await openRouting(page, posted, 10); await expect(button('All to L/R')).toHaveCount(0)
    await expect(button('1:1')).toHaveAttribute('aria-pressed', 'true'); await button('1:1').click(); await expect(undo).toBeDisabled()       // as it is already: no step
    await page.locator('[data-wire="0-0"]').click({ button: 'left', force: true }); await expect.poll(last).toBe(',R,,,,,,,,'); await expect(button('1:1')).toHaveAttribute('aria-pressed', 'false')
    await button('1:1').click(); await expect.poll(last).toBe('L,R,,,,,,,,'); await expect(button('1:1')).toHaveAttribute('aria-pressed', 'true'); expect(posted.at(-1).inputs[2].gain).toBe(1)
    await undo.click(); await expect.poll(last).toBe(',R,,,,,,,,'); await undo.click(); await expect.poll(last).toBe('L,R,,,,,,,,'); await expect(undo).toBeDisabled()
  })

  // Only WebKit marks texts while something is pulled, and these tests run in Chromium. So this asks whether it would be allowed to.
  test('while a line is pulled no text can be marked, before and after it can', async ({ page }) => {
    await openRouting(page, [])
    const may = () => page.evaluate(() => document.querySelector('.hint')!.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true })))
    const b = (await page.getByRole('button', { name: 'Connect source 4' }).boundingBox())!, field = page.getByRole('textbox', { name: 'Source 1 volume in dB' })
    expect(await may()).toBe(true)
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.mouse.move(b.x, b.y + 300, { steps: 3 }); expect(await may()).toBe(false)
    await page.mouse.up(); expect(await may()).toBe(true)
    await field.hover(); await page.mouse.down(); expect(await may()).toBe(true); await page.mouse.up()                    // what is typed can be marked
  })

  test('what is dragged does not jump if something above it goes away or appears', async ({ page }) => {
    // As the setup guide does, when the engine does not answer for a moment.
    const above = (h: number) => page.evaluate((h) => { let d = document.getElementById('above'); if (!d) { d = document.createElement('div'); d.id = 'above'; document.querySelector('main')!.prepend(d) } d.style.height = `${h}px` }, h)
    await openRouting(page, []); await above(200)
    const drag = async (knob: ReturnType<Page['locator']>, read: () => Promise<string>) => {
      const b = (await knob.boundingBox())!, x = b.x + b.width / 2, y = b.y + b.height / 2, seen: string[] = []
      await page.mouse.move(x, y); await page.mouse.down()
      for (const h of [200, 0, 400]) { await above(h); await page.mouse.move(x, y + 29); await page.mouse.move(x, y + 30); seen.push(await read()) }
      await page.mouse.up(); await above(200); expect(new Set(seen).size, seen.join(', ')).toBe(1)
    }
    await drag(page.getByRole('slider', { name: 'Source 1 volume' }), () => page.getByRole('textbox', { name: 'Source 1 volume in dB' }).inputValue())
    await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'EQ', exact: true }).click(); await page.getByRole('button', { name: 'Add band' }).first().click(); await above(200)
    const point = page.locator('.plot [data-band]').first(); await drag(point, async () => (await point.getAttribute('aria-valuetext'))!)
  })

  test('faders, dB fields and phase', async ({ page }) => {
    const posted: any[] = []
    await openRouting(page, posted)
    await page.getByRole('slider', { name: 'Master volume' }).focus()
    await page.keyboard.press('PageDown')
    await expect.poll(() => posted.at(-1)?.master).toBeCloseTo(0.501, 2)            // -6 dB
    const field = page.getByRole('textbox', { name: 'Source 1 volume in dB' })
    await field.fill('-20')
    await field.press('Enter')
    await expect.poll(() => posted.at(-1)?.inputs[0].gain).toBeCloseTo(0.1, 3)
    await field.fill('-40')
    await field.press('Escape')
    await expect(field).toHaveValue('-20.0')
    await page.getByRole('switch', { name: 'Output Right phase inverted' }).click()
    await expect.poll(() => posted.at(-1)?.outputs[1].phase).toBe(true)
    expect(posted.at(-1).inputs[0].gain).toBeCloseTo(0.1, 3)
  })
})
