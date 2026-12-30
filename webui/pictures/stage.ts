import type { Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recordRoom } from '../e2e/room'
import { deconvolve, type Sweep } from '../src/measure'
import { infoFrom, pack } from '../src/library'
import { ROOM, type Place } from '../src/placement'

// The real engine in its test mode: nothing is played, no device is opened, and it has a settings
// folder of its own. Everything in the pictures works. Only what would come from this Mac or from
// other programs is made up: names of devices, apps, tabs and tracks, and the spectrum.
export const ROOT = path.resolve(import.meta.dirname, '../..'), IMAGES = path.join(ROOT, 'docs/images')
const APP = process.env.VSC_APP ?? path.join(ROOT, 'engine/build/VSCEngine_artefacts/Release/VSC Engine.app/Contents/MacOS/VSC Engine')

const tile = (color: string, letter: string) => 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${color}"/><text x="32" y="43" font-family="Helvetica" font-size="32" font-weight="700" fill="#fff" text-anchor="middle">${letter}</text></svg>`).toString('base64')
const app = (id: number, name: string, bundleId: string, color: string, transport: string, peak: number, gain = 1) => ({ id, pid: id, name, bundleId, icon: tile(color, name[0]), level: 0, gain, transport, peak, inUse: peak > 0 })
const tab = (id: number, title: string, color: string, peak: number, volume: number, meta: any = null) => ({ id, title, url: `https://${title.split(' ')[0].toLowerCase()}.example/${id}`, icon: tile(color, title[0]), audible: peak > 0, playing: peak > 0, muted: false, inUse: peak > 0, volume, meta, peak })
const NAMES: [string, string][] = [['Test phones', 'Headphone amp'], ['Test desk', 'Desk speakers'], ['Test interface', 'Studio interface']]

// Starts it, with three outputs for the three modes.
export async function startEngine(signal: boolean | 'all' = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-pictures-')), port = 18100 + Math.floor(Math.random() * 800), base = `http://127.0.0.1:${port}`
  fs.mkdirSync(`${home}/plugins`); fs.writeFileSync(`${home}/outputs`, 'phones|2\ndesk|2\ninterface|10\n'); fs.writeFileSync(`${home}/midi`, '')
  const engine = spawn(APP, [], { stdio: 'ignore', env: { ...process.env, CFFIXED_USER_HOME: home, VSC_TEST_NO_AUDIO: '1', VSC_TEST_MIDI: `${home}/midi`, ...(signal ? { VSC_TEST_SIGNAL: signal === 'all' ? 'all' : '1' } : {}), VSC_TEST_PORT: `${port}`, VSC_TEST_OUTPUTS: `${home}/outputs`, VSC_TEST_PLUGINS: `${home}/plugins` } })
  const send = async (url: string, body?: any) => {
    const raw = body instanceof Uint8Array, r = await fetch(base + url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }, body: raw ? Buffer.from(body) : JSON.stringify(body) })
    if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text()}`)
    return r.json().catch(() => null)
  }
  for (let i = 0; ; i++) { try { await send('/api/presets'); break } catch (e) { if (i > 100) throw e; await new Promise((d) => setTimeout(d, 100)) } }
  for (const [mode, device] of [['headphones', 'phones'], ['loudspeakers', 'desk'], ['multichannel', 'interface']]) await send('/api/listening', { mode, device })
  await send('/api/output-device', { uid: 'phones' })
  const stop = async () => { engine.kill('SIGTERM'); await new Promise((d) => engine.once('exit', d)); fs.rmSync(home, { recursive: true, force: true }) }
  // A MIDI device: "+ id|name" plugs it in, "> id b0 07 40" is a message. slide: a control that is moved.
  const midi = (...lines: string[]) => fs.appendFileSync(`${home}/midi`, lines.map((l) => l + '\n').join(''))
  const slide = async (number: number, from: number, to: number, step = 3) => { for (let v = from; from < to ? v <= to : v >= to; v += from < to ? step : -step) { midi(`> desk b0 ${number.toString(16)} ${v.toString(16)}`); await new Promise((d) => setTimeout(d, 12)) } }
  return { base, send, stop, midi, slide }
}

// signal: what the apps play. all: noise in every channel.
export async function stage(page: Page, signal: true | 'all' = true) {
  const { base, send, stop, midi, slide } = await startEngine(signal)

  let apps = [app(1, 'Spotify', 'com.spotify.client', '#1f9d55', 'full', 0.45), app(2, 'Firefox', 'org.mozilla.firefox', '#d9622b', 'extension', 0.3), app(3, 'Zoom', 'us.zoom.xos', '#2f6fed', 'none', 0.12, 1.33),
    app(4, 'Games', 'com.example.games', '#8a5a2b', 'none', 0.3, 0.5), app(5, 'Mail', 'com.example.mail', '#4a5bd4', 'none', 0)]
  let tabs = [tab(11, 'Concert recording', '#7a3b8f', 0.26, 1, { title: 'Evening concert', artist: 'City Orchestra', album: 'Live', art: '' }), tab(12, 'Radio stream', '#23808a', 0.16, 0.4), tab(13, 'Standup call', '#555b64', 0, 1)]
  await send('/api/settings/ducking', { enabled: true, db: 12, attackMs: 80, releaseMs: 400, triggers: ['us.zoom.xos'], exempt: ['com.example.games'] })
  const now = () => Date.now() / 1000, beat = (i: number) => (0.62 + 0.38 * Math.abs(Math.sin(now() * 3.1 + i * 1.3)) ** 0.5 * (0.8 + 0.2 * Math.sin(now() * 1.1 + i)))
  const heard = (x: { peak: number }, gain: number, i: number) => +(x.peak * gain * beat(i)).toFixed(4)
  // Like music: strong bass, falling to the treble, never still.
  const spectrum = (off: number) => Array.from({ length: 256 }, (_, i) => off - 24 - 26 * (i / 255) ** 1.6 - (i < 24 ? (24 - i) * 0.9 : 0) + 5 * Math.sin(i * 0.17 + now() * 2.1) * Math.sin(i * 0.043 - now() * 1.3) + 3 * Math.sin(i * 0.71 + now() * 5) * Math.sin(now() * 3 + i * 0.11))
  const tabsOut = () => ({ browsers: [{ browser: 'firefox', current: true, roles: true, tabs: tabs.map(({ peak, ...t }) => t) }] })
  const sample: Record<string, (body: any) => any> = {
    '/api/app-mixer': () => ({ available: true, accessibility: true, apps: apps.map(({ peak, ...a }) => a) }),
    '/api/app-mixer/levels': () => ({ levels: { ...Object.fromEntries(apps.map((a, i) => [a.id, a.id === 2 ? heard(a, a.gain * Math.max(...tabs.map((t) => (t.muted ? 0 : t.volume))), 5) : heard(a, a.gain, i)])), ...Object.fromEntries(tabs.map((t, i) => [`firefox:${t.id}`, t.muted ? 0 : heard(t, t.volume, 5 + i)])) } }),
    '/api/app-mixer/gain': (b) => { apps = apps.map((a) => (a.id === b.id ? { ...a, gain: b.gain } : a)); return {} },
    '/api/browser/tabs': tabsOut,
    '/api/browser/tab-role': (b) => { tabs = tabs.map((t) => (t.id === b.tabId ? { ...t, role: b.role || undefined } : t)); return {} },
    '/api/browser/tab-command': (b) => { tabs = tabs.map((t) => (t.id !== b.tabId ? t : b.cmd === 'volume' ? { ...t, volume: b.value } : b.cmd === 'mute' ? { ...t, muted: !!b.value } : t)); return {} },
    '/api/browser/plugin': () => ({ browsers: [{ browser: 'firefox', name: 'Firefox', connected: true, current: true, stays: true }] }),
    '/api/now-playing': () => ({ apps: [{ id: 1, title: 'Night drive', artist: 'The Examples', album: 'Second take', art: '', kind: '', playing: true, sampleRate: 0, bitRate: 0, duration: 205, position: 61 }] }),
    '/api/input-devices': () => ({ devices: [{ name: 'Measurement microphone', uid: 'mic', inputChannels: 1 }], current: '', active: false }),
    '/api/audio-settings': () => ({ sampleRate: 48000, bufferSize: 256, sampleRates: [44100, 48000, 96000], bufferSizes: [128, 256, 512] }),
    '/api/spectrum': () => ({ in: spectrum(0), outMono: spectrum(-4), outL: spectrum(-5), outR: spectrum(-5) }),
    '/api/setup': () => ({ device: 'VSC 16ch', microphone: 'granted', selected: true, status: '' }),        // else it depends on what this Mac plays on
    '/api/scenes': () => ({ scenes: ['Working', 'Movie night'], active: 'Working' }),
  }
  await page.addInitScript(() => localStorage.setItem('vsc.tour', 'seen'))
  await page.route('**/api/**', async (route) => {
    const r = route.request(), made = sample[new URL(r.url()).pathname]
    try {
      if (made) return await route.fulfill({ json: made(r.method() === 'POST' ? r.postDataJSON() : null) })
      if (r.url().includes('/measurements/file')) return await route.continue()
      const got = await route.fetch(); let text = await got.text()
      for (const [a, b] of NAMES) text = text.replaceAll(a, b)
      await route.fulfill({ response: got, body: text })
    } catch { /* the page has gone */ }
  })
  const view = async (name: string) => { await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name, exact: true }).click(); await page.waitForTimeout(250) }
  const close = async () => { await page.unrouteAll({ behavior: 'ignoreErrors' }); await stop() }
  return { base, send, view, close, midi, slide }
}

// Two loudspeakers in a calculated room, "measured" at three places, as a file of VSC.
export function measurement(walls = [0.8, 0.75, 0.8, 0.78, 0.6, 0.7], until = 0.4): Uint8Array {
  const s: Sweep = { inRate: 48000, ratio: 1, f1: 15, f2: 22000, seconds: 1.5, levelDb: -20, thenAt: 1.8 }, places = ['0,0', '-15,0', '15,0']
  const at: Place = { wall: 90, left: 110, base: 170, seat: 160, high: 110, ear: 118 }, room = { ...ROOM, length: 520, width: 410 }
  const shots = Object.fromEntries(places.flatMap((p) => { const x = +p.split(',')[0]; return deconvolve(recordRoom(s, room, { ...at, left: at.left - x }, { until, noise: 1e-5, walls, low: 45 } as any), s).map((shot, ch) => [`${p}:${ch}`, shot]) }))
  return pack(infoFrom({ date: '2026-12-20T18:30:00Z', loudspeaker: 'Desk speakers', output: 'desk', mic: 'Measurement microphone', cols: 3, rows: 1, step: 15, places }), shots)
}
