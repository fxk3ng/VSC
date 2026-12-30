import { expect, test, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { IMAGES, measurement, stage } from './stage'

test.use({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })
type Stage = Awaited<ReturnType<typeof stage>>
// Another mode, once the engine is in it.
const mode = async (page: Page, s: Stage, name: string, key: string) => {
  await page.getByRole('group', { name: 'Listen with' }).getByRole('button', { name }).click()
  await expect.poll(async () => (await s.send('/api/output-profile')).listening.now).toBe(key)
}

test('pictures', async ({ page }) => {
  const s = await stage(page), errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const shoot = async (name: string, height = 800) => { await page.setViewportSize({ width: 1280, height }); await page.mouse.move(2, 2); await page.waitForTimeout(700); await page.screenshot({ path: `${IMAGES}/${name}.png` }) }
  try {
    await page.goto(s.base); await s.view('Apps'); await shoot('apps')

    await s.view('EQ'); await page.getByRole('tab', { name: 'Database' }).click()
    await page.getByLabel('Search headphones').fill('HD 650 oratory'); await page.getByRole('list', { name: 'Headphones' }).getByRole('button').first().click()
    await page.getByRole('tab', { name: 'Edit by hand' }).click(); await page.getByRole('group', { name: 'Live signal' }).getByRole('button', { name: 'Curve' }).click(); await shoot('eq')

    await mode(page, s, 'Multichannel', 'multichannel'); await s.send('/api/speakers', { layout: '7', sub: true, upmix: true, even: true }); await page.reload()
    await s.view('Loudspeakers'); await shoot('loudspeakers')
    await s.view('Routing'); await shoot('routing')

    await mode(page, s, '2.0', 'loudspeakers'); await s.send('/api/measurements/file?name=Desk%20speakers', measurement()); await page.reload()
    await s.view('Measure'); await page.getByRole('button', { name: 'Setup assistant' }).click(); await page.getByRole('group', { name: 'Shape of the room' }).getByRole('button', { name: 'L-shape' }).click(); await shoot('room', 870)
    await page.getByRole('button', { name: 'Close' }).click()
    await s.view('EQ'); await page.getByRole('tab', { name: 'Measurement' }).click()
    await page.getByRole('button', { name: /^Desk speakers/ }).click(); await page.getByRole('button', { name: 'Warm', exact: true }).click(); await page.waitForTimeout(600); await shoot('measurement', 870)
    // The same loudspeakers in a room with hardly anything in it.
    await s.send('/api/measurements/file?name=Living%20room', measurement([0.9, 0.9, 0.9, 0.9, 0.84, 0.9], 0.6)); await page.reload()
    await s.view('Measure'); await page.getByRole('group', { name: 'Living room' }).getByRole('button', { name: 'Furniture' }).click(); await page.getByRole('status').filter({ hasText: 'about' }).waitFor(); await shoot('furniture', 1010)
    expect(errors).toEqual([])
  } finally { await s.close() }
})

test('pictures of a source with ten channels', async ({ page }) => {
  const s = await stage(page, 'all')
  try {
    await page.goto(s.base); await mode(page, s, '2.0', 'loudspeakers')
    await s.send('/api/source', { format: '5.1.4' }); await s.send('/api/routing', { inputs: Array.from({ length: 16 }, (_, i) => ({ gain: i < 10 ? [1, 1, 0.9, 0.6, 0.5, 0.5, 0.35, 0.35, 0.3, 0.3][i] : 1, phase: false })) })
    await s.view('Routing'); await page.getByRole('region', { name: 'Mix' }).waitFor(); await page.waitForTimeout(3000)
    await page.setViewportSize({ width: 1280, height: 1080 }); await page.mouse.move(2, 2); await page.waitForTimeout(500); await page.screenshot({ path: `${IMAGES}/formats.png` })
  } finally { await s.close() }
})

test('picture of faders assigned to a MIDI device', async ({ page }) => {
  const s = await stage(page), link = (target: string, label: string, number: number) => ({ target, label, device: 'Desk faders', deviceId: 'desk', channel: 1, number, kind: 'cc' })
  try {
    s.midi('+ desk|Desk faders'); await s.send('/api/midi', { links: [link('app:com.spotify.client', 'Spotify', 1), link('app:org.mozilla.firefox', 'Firefox', 2), link('tab:firefox:concert.example', 'concert.example in Firefox', 3), link('app:us.zoom.xos', 'Zoom', 5)] })
    await page.goto(s.base); await page.getByRole('button', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Assign faders' }).click(); await s.view('Apps'); await page.getByRole('button', { name: 'Assign Games' }).click()
    await page.setViewportSize({ width: 1280, height: 700 }); await page.mouse.move(2, 2); await page.waitForTimeout(700); await page.screenshot({ path: `${IMAGES}/midi.png` })
  } finally { await s.close() }
})

test('picture of the panel in the menu bar', async ({ page }) => {
  const s = await stage(page)
  try {
    await page.setViewportSize({ width: 380, height: 900 }); await page.goto(`${s.base}/?menu`); await page.getByLabel('Spotify volume').waitFor(); await page.waitForTimeout(1200)
    const height = await page.locator('.menu').evaluate((m) => Math.ceil(m.getBoundingClientRect().height))
    await page.setViewportSize({ width: 380, height }); await page.waitForTimeout(400); await page.screenshot({ path: `${IMAGES}/menu.png` })
  } finally { await s.close() }
})

test.describe('demo', () => {
  test.use({ viewport: { width: 1240, height: 820 }, deviceScaleFactor: 1 })
  test('demo', async ({ page }) => {
    // A pointer and a caption, which a recording does not have by itself.
    await page.addInitScript(() => addEventListener('DOMContentLoaded', () => {
      const dot = document.createElement('div'), text = document.createElement('div')
      dot.innerHTML = '<svg width="26" height="30" viewBox="0 0 26 30"><path d="M3 2v21l5.5-5 3.8 8.6 4-1.8-3.8-8.4h7.7z" fill="#fff" stroke="#000" stroke-width="1.6"/></svg>'
      dot.style.cssText = 'position:fixed;left:0;top:0;z-index:99999;pointer-events:none;transform:translate(560px,640px)'
      text.id = 'caption'; text.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99998;pointer-events:none;height:64px;line-height:64px;text-align:center;background:#f2f4f6;color:#101214;font-size:27px;font-weight:600'
      const last = JSON.parse(sessionStorage.getItem('demo') ?? '{}'); if (last.at) dot.style.transform = last.at; text.textContent = last.text ?? ''; text.hidden = !last.text
      document.body.append(dot, text)
      const keep = () => sessionStorage.setItem('demo', JSON.stringify({ at: dot.style.transform, text: text.textContent }))
      addEventListener('pointermove', (e) => { dot.style.transform = `translate(${e.clientX - 3}px,${e.clientY - 2}px)`; keep() }, true)
      addEventListener('pointerdown', () => dot.animate([{ scale: '1' }, { scale: '0.75' }, { scale: '1' }], 260), true)
      ;(window as any).caption = (t: string) => { text.textContent = t; text.hidden = !t; keep() }
    }))
    const s = await stage(page), wait = (ms: number) => page.waitForTimeout(ms), say = (t: string) => page.evaluate((x) => (window as any).caption(x), t)
    let at = { x: 560, y: 640 }
    const glide = async (x: number, y: number, ms = 450) => {
      const from = at, start = Date.now()
      for (let t = 0; t < 1;) { t = Math.min(1, (Date.now() - start) / ms); const e = t * t * (3 - 2 * t); await page.mouse.move(from.x + (x - from.x) * e, from.y + (y - from.y) * e); await wait(12) }
      at = { x, y }
    }
    const middle = async (l: Locator) => { const b = (await l.boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2] as const }
    const press = async (l: Locator, ms = 450) => { await glide(...await middle(l), ms); await wait(80); await page.mouse.down(); await wait(60); await page.mouse.up(); await wait(120) }
    const drag = async (dx: number, dy: number, ms = 800) => { await page.mouse.down(); await glide(at.x + dx, at.y + dy, ms); await page.mouse.up() }
    const views = (n: string) => page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: n, exact: true }), button = (n: string | RegExp) => page.getByRole('button', { name: n, exact: typeof n === 'string' })
    const listen = async (name: string, key: string) => { await press(page.getByRole('group', { name: 'Listen with' }).getByRole('button', { name })); await expect.poll(async () => (await s.send('/api/output-profile')).listening.now).toBe(key) }
    try {
      // What is not worth showing is done beforehand.
      await s.send('/api/listening', { mode: 'multichannel' }); await s.send('/api/speakers', { layout: '5', sub: true, upmix: false })
      await s.send('/api/listening', { mode: 'loudspeakers' }); await s.send('/api/measurements/file?name=Desk%20speakers', measurement()); await s.send('/api/listening', { mode: 'headphones' })
      await page.goto(s.base); await s.view('EQ'); await page.getByRole('group', { name: 'Live signal' }).getByRole('button', { name: 'Curve' }).click(); await s.view('Apps'); await wait(500)
      const film = await record(page)

      await say('A volume for every app and every browser tab'); await wait(900)
      const fader = page.getByLabel('Spotify volume'), box = (await fader.boundingBox())!, zero = 0.752
      await glide(box.x + box.width * zero, box.y + box.height / 2, 600); await drag(-box.width * 0.2, 0, 900); await wait(350)
      await press(button('Mute tab Concert recording')); await wait(800)

      await say('Corrections for thousands of headphones'); await press(views('EQ'))
      await press(page.getByRole('tab', { name: 'Database' })); await press(page.getByLabel('Search headphones'), 350); await page.keyboard.type('hd 650 ora', { delay: 60 }); await wait(250)
      await press(page.getByRole('list', { name: 'Headphones' }).getByRole('button').first(), 350); await wait(500)
      await say('And an equalizer to make them yours'); await press(page.getByRole('tab', { name: 'Edit by hand' })); await wait(300)
      await glide(...await middle(page.getByRole('slider', { name: 'Band 1, Low shelf' }))); await drag(60, -34, 800); await wait(600)

      await say('Stereo becomes 5.1 or 7.1'); await listen('Multichannel', 'multichannel'); await press(views('Loudspeakers')); await wait(250)
      await press(page.getByRole('switch', { name: 'Upmix on' })); await wait(900); await press(button('7.1')); await wait(1000)
      await say('Every signal goes where you want it'); await press(views('Routing')); await wait(1500)

      await say('Suggests where to put loudspeakers and seat'); await listen('2.0', 'loudspeakers'); await press(views('Measure')); await press(button('Setup assistant')); await wait(350)
      await press(button('L-shape')); await wait(1200)
      await say('Measures your loudspeakers and corrects them'); await press(views('EQ')); await press(page.getByRole('tab', { name: 'Measurement' })); await wait(250); await press(button(/^Desk speakers/)); await wait(600)
      await glide(560, 560, 300); await page.mouse.wheel(0, 170); await wait(500)
      await press(button('Warm')); await wait(1200)
      await press(button('Neutral')); await wait(1300)
      await film.save(`${IMAGES}/demo.gif`)
    } finally { await s.close() }
  })
})

// Everything the page shows, with the time of each picture, as an animated GIF. Needs ffmpeg.
async function record(page: Page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-demo-')), cdp = await page.context().newCDPSession(page), frames: { file: string; at: number }[] = []
  cdp.on('Page.screencastFrame', (f) => {
    const file = `${dir}/${String(frames.length).padStart(5, '0')}.png`; fs.writeFileSync(file, Buffer.from(f.data, 'base64'))
    frames.push({ file, at: f.metadata.timestamp! }); cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 2 })
  return { save: async (to: string) => {
    await cdp.send('Page.stopScreencast')
    fs.writeFileSync(`${dir}/list`, frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.001, (frames[i + 1]?.at ?? f.at + 1) - f.at).toFixed(4)}\n`).join(''))
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', `${dir}/list`, '-vf', 'fps=12.5,split[a][b];[a]palettegen=max_colors=96:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', to])
    console.log(`demo: ${frames.length} pictures, ${(frames.at(-1)!.at - frames[0].at).toFixed(1)} s, ${(fs.statSync(to).size / 1e6).toFixed(1)} MB`)
    fs.rmSync(dir, { recursive: true, force: true })
  } }
}
