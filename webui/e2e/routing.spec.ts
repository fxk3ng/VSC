import { test, expect, type Page } from '@playwright/test'

const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
async function openRouting(page: Page, posted: any[]) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') {
      if (path === '/api/routing') posted.push(route.request().postDataJSON())
      return route.fulfill({ json: {} })
    }
    if (path === '/api/routing') return route.fulfill({ json: { master: 1, inputs: strips(4), outputs: strips(2), numInputs: 4, numOutputs: 2,
      matrix: [[true, false], [false, true], [false, false], [false, false]] } })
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
