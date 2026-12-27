import { test, expect, type Page } from '@playwright/test'

const strips = (n: number) => Array.from({ length: n }, () => ({ gain: 1, phase: false }))
async function open(page: Page, posted: { path: string; body: any }[] = []) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'POST') { posted.push({ path, body: route.request().postDataJSON() }); return route.fulfill({ json: {} }) }
    if (path === '/api/routing') return route.fulfill({ json: { master: 1, inputs: strips(4), outputs: strips(2), numInputs: 4, numOutputs: 2,
      matrix: [[true, false], [false, true], [false, false], [false, false]] } })
    if (path === '/api/eq') return route.fulfill({ json: { global: [], channels: [[], []], numChannels: 2 } })
    return route.fulfill({ json: {} })
  })
  await page.goto('/')
  await page.waitForLoadState('networkidle')
}
const zoom = (page: Page) => page.getByRole('group', { name: 'Size of the view' })
const set = async (page: Page, percent: number) => {
  await zoom(page).getByRole('button', { name: /set to 100/ }).click()
  while (!(await zoom(page).textContent())!.includes(`${percent} %`))
    await zoom(page).getByRole('button', { name: percent > 100 ? 'Larger' : 'Smaller' }).click()
}
const mid = async (l: ReturnType<Page['locator']>) => { const b = (await l.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const }

test('plus and minus change the size of everything, and it is remembered', async ({ page }) => {
  await open(page)
  const height = async () => (await page.getByRole('button', { name: 'Settings' }).boundingBox())!.height
  expect(await height()).toBeCloseTo(36, 0)
  await set(page, 150)
  expect(await height()).toBeCloseTo(54, 0)
  await page.reload()
  await expect(zoom(page)).toContainText('150 %')
  expect(await height()).toBeCloseTo(54, 0)
  await zoom(page).getByRole('button', { name: /set to 100/ }).click()
  expect(await height()).toBeCloseTo(36, 0)
  await set(page, 50)
  await expect(zoom(page).getByRole('button', { name: 'Smaller' })).toBeDisabled()
  await set(page, 200)
  await expect(zoom(page).getByRole('button', { name: 'Larger' })).toBeDisabled()
})

test('nothing is cut off, down to the smallest window at the largest size', async ({ page }) => {
  await open(page)
  await set(page, 200)
  for (const width of [1280, 900, 420]) {
    await page.setViewportSize({ width, height: 800 })
    for (const view of ['EQ', 'Routing', 'Apps', 'Microphone']) {
      await page.getByRole('button', { name: view, exact: true }).click()
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(over, `${view} at ${width}`).toBeLessThanOrEqual(1)
      const b = (await zoom(page).getByRole('button', { name: 'Smaller' }).boundingBox())!
      expect(b.x).toBeGreaterThanOrEqual(0)
      expect(b.x + b.width).toBeLessThanOrEqual(width)
    }
  }
})

for (const percent of [50, 125, 200]) test(`the pointer still hits what it points at, at ${percent} %`, async ({ page }) => {
  const posted: { path: string; body: any }[] = []
  await open(page, posted)
  await set(page, percent)

  // EQ: a double-click on the 1 kHz line adds a band at 1 kHz; it lands under the pointer and stays there while dragged.
  await page.getByRole('group', { name: 'EQ curve' }).evaluate((el) => el.scrollIntoView({ block: 'end' }))
  const plot = (await page.getByRole('group', { name: 'EQ curve' }).boundingBox())!
  const [x, y] = [(await mid(page.locator('.plot text', { hasText: /^1k/ }).first()))[0], plot.y + plot.height * 0.4]
  await page.mouse.dblclick(x, y)
  const point = page.getByRole('slider', { name: /^Band 1/ }).locator('circle')
  await expect.poll(() => posted.filter((p) => p.path === '/api/eq').at(-1)?.body.global?.[0]?.frequency).toBeGreaterThan(960)
  expect(posted.filter((p) => p.path === '/api/eq').at(-1)!.body.global[0].frequency).toBeLessThan(1040)
  let at = await mid(point)
  expect(Math.hypot(at[0] - x, at[1] - y)).toBeLessThan(4)
  await page.mouse.move(...at)
  await page.mouse.down()
  await page.mouse.move(x + 90, y - 20, { steps: 4 })
  await page.mouse.up()
  at = await mid(point)
  expect(Math.hypot(at[0] - x - 90, at[1] - y + 20)).toBeLessThan(4)

  // Routing: a line ends where the pointer lets go, and a fader follows it.
  await page.getByRole('button', { name: 'Routing', exact: true }).click()
  await page.getByRole('button', { name: 'Connect source 4' }).scrollIntoViewIfNeeded()
  const from = await mid(page.getByRole('button', { name: 'Connect source 4' }))
  const left = await mid(page.getByRole('switch', { name: 'Output Left phase inverted' }))
  await page.mouse.move(...from)
  await page.mouse.down()
  await page.mouse.move(left[0], left[1] - 26 * percent / 100, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => posted.filter((p) => p.path === '/api/routing').at(-1)?.body.matrix[3]).toEqual([true, false])
  const fader = page.getByRole('slider', { name: 'Source 1 volume' })
  await fader.scrollIntoViewIfNeeded()
  const f = await mid(fader)
  await page.mouse.move(...f)
  await page.mouse.down()
  await page.mouse.move(f[0], f[1] + 30 * percent / 100, { steps: 4 })
  await page.mouse.up()
  const g = await mid(fader)
  expect(Math.abs(g[1] - f[1] - 30 * percent / 100)).toBeLessThan(2)
})
