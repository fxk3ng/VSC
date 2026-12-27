// Both extensions in real browsers.  Run:  node browser-extension-live-test.mjs [firefox|chrome]
//
// Uses the Firefox in /Applications and the Chromium of Playwright, headless, each with a
// profile of its own that is deleted afterwards, and a stand-in for VSC on another port.
// Nothing is heard: Firefox plays at volume 0, Chromium into a dummy output. Takes about
// 30 s. The logic is tested by browser-extension-test.mjs; this is about what only a real
// browser can tell: what a capture hears, and that the media keep playing.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const root = path.dirname(fileURLToPath(import.meta.url)), FIREFOX = '/Applications/Firefox.app/Contents/MacOS/firefox'
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const temp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `vsc-${name}-`))
let failed = 0
const check = (what, ok, seen = '') => { if (!ok) failed++; console.log(ok ? '  PASS' : '  FAIL', what, ok ? '' : JSON.stringify(seen)) }

function tone (db, hz, seconds = 30, rate = 48000) {
  const n = seconds * rate, b = Buffer.alloc(44 + n * 4), top = 10 ** (db / 20) * 32767
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22)
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40)
  for (let i = 0; i < n; i++) { const v = Math.round(top * Math.sin(2 * Math.PI * hz * i / rate)); b.writeInt16LE(v, 44 + i * 4); b.writeInt16LE(v, 46 + i * 4) }
  return b
}
const serve = (answer) => new Promise((ok) => {
  const s = http.createServer(answer)
  s.listen(0, '127.0.0.1', () => ok({ port: s.address().port, close () { s.closeAllConnections(); s.close() } }))
})

async function firefox (extension) {
  const profile = temp('profile')
  fs.writeFileSync(profile + '/user.js', Object.entries({ 'media.volume_scale': '0', 'media.autoplay.default': 0, 'media.autoplay.blocking_policy': 0, 'app.update.auto': false,
    'app.update.disabledForTesting': true, 'browser.shell.checkDefaultBrowser': false, 'datareporting.policy.dataSubmissionEnabled': false }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'))
  const p = spawn(FIREFOX, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const url = await new Promise((ok, no) => { let log = ''; p.stderr.on('data', (d) => { log += d; const m = /BiDi listening on (ws:\S+)/.exec(log); if (m) ok(m[1]) }); setTimeout(() => no(new Error('Firefox did not start')), 30000).unref() })
  const ws = new WebSocket(url + '/session'), open = new Map()
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no })
  let n = 0
  ws.onmessage = (m) => { const d = JSON.parse(m.data), w = open.get(d.id); open.delete(d.id); if (w) d.type === 'error' ? w[1](new Error(d.message)) : w[0](d.result) }
  const cmd = (method, params) => new Promise((ok, no) => { open.set(++n, [ok, no]); ws.send(JSON.stringify({ id: n, method, params })) })
  await cmd('session.new', { capabilities: {} })
  await cmd('webExtension.install', { extensionData: { type: 'path', path: extension } })
  return {
    async page (address) {
      const { context } = await cmd('browsingContext.create', { type: 'tab' })
      await cmd('browsingContext.navigate', { context, url: address, wait: 'complete' })
      return async (f, ...a) => {
        const r = await cmd('script.evaluate', { expression: `(async () => JSON.stringify(await (${f})(...${JSON.stringify(a)})))()`, target: { context }, awaitPromise: true, userActivation: true })
        if (r.type === 'exception') throw new Error(r.exceptionDetails.text)
        return r.result.value && JSON.parse(r.result.value)
      }
    },
    async close () { await Promise.race([cmd('browser.close', {}).catch(() => {}), sleep(3000)]); await Promise.race([new Promise((ok) => p.on('exit', ok)), sleep(4000)]); if (p.exitCode === null) p.kill(); fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) },
  }
}

async function chrome (extension) {
  const { chromium } = createRequire(root + '/webui/package.json')('@playwright/test')
  // The one Playwright wants, or any other it has left here.
  const all = path.join(os.homedir(), 'Library/Caches/ms-playwright'), wanted = chromium.executablePath()
  const executablePath = fs.existsSync(wanted) ? wanted : fs.globSync('chromium-*/*/*.app/Contents/MacOS/*', { cwd: all }).map((f) => path.join(all, f)).at(-1)
  if (!executablePath) throw new Error('no Chromium. In webui, run: npx playwright install chromium')
  const c = await chromium.launchPersistentContext('', { executablePath, headless: false,
    args: ['--headless=new', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] })
  return {
    async page (address) { const p = await c.newPage(); await p.goto(address); return (f, ...a) => p.evaluate(`(${f})(...${JSON.stringify(a)})`) },
    close: () => c.close(),
  }
}

async function test (name, start) {
  console.log(`\n${name}:`)
  const vsc = { tabs: [], levels: {}, watched: true, requests: 0, bytes: 0 }
  const server = await serve((q, r) => {
    let body = ''
    q.on('data', (d) => { body += d }).on('end', () => {
      const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': q.headers.origin ?? '*', 'Access-Control-Allow-Headers': 'Content-Type, X-VSC-Extension' }
      r.writeHead(200, headers)
      if (q.method !== 'POST') return r.end()
      const m = JSON.parse(body)
      vsc.requests++; vsc.bytes += body.length; vsc.levels = m.levels ?? {}
      if (m.tabs) { vsc.tabs = m.tabs; vsc.rev = m.rev }
      r.end(JSON.stringify({ commands: [], duck: [], resend: m.rev !== vsc.rev, watched: vsc.watched, next: vsc.watched ? 50 : 500 }))
    })
  })
  const files = { '/a.wav': tone(-20, 440), '/b.wav': tone(-26, 1000) }
  const site = () => serve((q, r) => {
    const f = files[q.url], from = +(/bytes=(\d+)-/.exec(q.headers.range ?? '')?.[1] ?? 0)
    if (!f) { r.writeHead(200, { 'Content-Type': 'text/html' }); return r.end(`<title>${q.url.slice(1)}</title><body>`) }
    r.writeHead(q.headers.range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': f.length - from, ...(q.headers.range ? { 'Content-Range': `bytes ${from}-${f.length - 1}/${f.length}` } : {}) })
    r.end(f.subarray(from))
  })
  const [here, elsewhere] = [await site(), await site()], u = `http://127.0.0.1:${here.port}/`

  // The real extension; only the address of VSC differs.
  const dir = temp('extension')
  fs.cpSync(path.join(root, `${name}-extension`), dir, { recursive: true })
  for (const f of ['background.js', 'manifest.json']) fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(dir, f), 'utf8').replaceAll('127.0.0.1:8777/*', '127.0.0.1/*').replaceAll('127.0.0.1:8777', `127.0.0.1:${server.port}`))

  const db = (title) => { const l = vsc.levels[vsc.tabs.find((t) => t.title === title)?.id]; return l && +(20 * Math.log10(l[0])).toFixed(1) }
  const rms = (title) => { const l = vsc.levels[vsc.tabs.find((t) => t.title === title)?.id]; return l && +(10 * Math.log10(l[1])).toFixed(1) }
  const heard = () => vsc.tabs.filter((t) => t.audible).map((t) => t.title).sort().join('')
  const until = async (f, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (f()) return true; return false }
  const near = (a, b, d = 0.3) => a !== undefined && Math.abs(a - b) <= d
  const play = async (src, volume, shadow) => {
    const el = window.el = document.createElement('audio')
    let at = document.body
    if (shadow) { at = document.createElement('div').attachShadow({ mode: 'open' }); document.body.append(at.host) }
    at.append(el); el.loop = true; el.volume = volume; el.src = src
    await el.play()
  }
  const speed = async (page) => { const at = () => [el.currentTime, performance.now()]; const a = await page(at); await sleep(1000); const b = await page(at); return (b[0] - a[0]) * 1000 / (b[1] - a[1]) }

  let browser
  try {
    browser = await start(dir)
    const a = await browser.page(u + 'A'), b = await browser.page(u + 'B'), c = await browser.page(u + 'C')
    await a(play, '/a.wav', 1)
    check('a tab that plays is reported', await until(() => heard() === 'A'), heard())
    check('and not measured as long as it is alone', !Object.keys(vsc.levels).length, vsc.levels)
    await b(play, '/b.wav', 0.5)
    check('a second one is measured, at the volume it has in the page', await until(() => near(db('B'), -32)), db('B'))
    check('so is its energy', await until(() => near(rms('B'), -35), 12000), rms('B'))
    // Firefox cannot start to listen in the middle without a dropout. VSC works that tab out from the rest.
    if (name === 'chrome') check('and the first one as well', await until(() => near(db('A'), -20)), db('A'))
    else check('the first one is left alone', db('A') === undefined, db('A'))
    const s = await speed(b)
    check('it plays on at normal speed', near(s, 1, 0.05), s)
    await c(play, `http://127.0.0.1:${elsewhere.port}/a.wav`, 1)
    check('sound from another site is reported as unknown', await until(() => heard() === 'ABC') && (await sleep(700), db('C') === undefined), [heard(), db('C')])
    await a(() => el.pause()); await a(() => el.play())
    check('a tab that starts again is measured', await until(() => near(db('A'), -20)), db('A'))
    await c(() => el.pause()); await c(play, '/a.wav', 1, true)
    if (name === 'chrome') check('also inside a shadow root', await until(() => near(db('C'), -20)), db('C'))
    vsc.watched = false
    await until(() => !Object.keys(vsc.levels).length); await sleep(600)
    vsc.requests = vsc.bytes = 0; await sleep(2000)
    check('nobody looks: a few tiny requests', vsc.requests <= 6 && vsc.bytes / vsc.requests < 200 && !Object.keys(vsc.levels).length, [vsc.requests, vsc.bytes])
    vsc.watched = true
    check('and measured again when somebody does', await until(() => near(db('A'), -20) && near(db('B'), -32)), vsc.levels)
  } catch (e) { check('runs', false, String(e)) } finally {
    await browser?.close()
    for (const x of [server, here, elsewhere]) x.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const which = process.argv[2]
if (which !== 'chrome') { if (fs.existsSync(FIREFOX)) await test('firefox', firefox); else console.log('Firefox is not installed: skipped') }
if (which !== 'firefox') await test('chrome', chrome)
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
