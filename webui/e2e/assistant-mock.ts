import type { Page } from '@playwright/test'
import type { Sweep } from '../src/measure'
import { Place, Room, ROOM, SOUND } from '../src/placement'
import { Files, library } from './library-mock'
import { More, recordRoom } from './room'

// An engine whose loudspeakers play in the room of room.ts.
export const FS = 48000, MADE: Room = { ...ROOM, length: 520, width: 410 }, HERE: Place = { wall: 90, left: 110, base: 170, seat: 160, high: 110, ear: 118 }
export const PAIR: Sweep = { inRate: FS, ratio: 1, f1: 15, f2: 22000, seconds: 1.5, levelDb: -20, thenAt: 1.8 }

export type Call = { path: string; body: any }
// Loudspeakers and microphone stand where `real` says, not where the page thinks they do.
export async function open(page: Page, o: { calls: Call[]; real: { place: Place; x: number; y: number }; files?: Files; state?: any; walls?: More['walls']; low?: number; until?: number }) {
  const lib = library(o.files ?? new Map(), o.state)
  let status: any = { state: 'idle', id: 0 }, raw = Buffer.alloc(0), id = 0
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname, json = (d: any) => route.fulfill({ json: d }), post = route.request().method() === 'POST', body = post && path !== '/api/measurements/file' ? route.request().postDataJSON() : null
    if (await lib(route, body)) return
    if (post) o.calls.push({ path, body })
    if (path === '/api/measure/start') {
      const s: Sweep = { ...PAIR, levelDb: body.levelDb, seconds: 1.2, thenAt: body.then === undefined ? 0 : 1.5 }, { place, x, y } = o.real
      // To the side means closer to one of the two: the room is that of the centre, the arrival is not.
      const lag = (Math.hypot(place.base / 2 - x, place.seat - y) - Math.hypot(place.base / 2 + x, place.seat - y)) / 100 / SOUND, opts = { walls: o.walls, low: o.low, until: o.until ?? 0.35, noise: 1e-5, gain: 0.6 }
      const one = (side: number, latency: number) => recordRoom({ ...s, thenAt: 0 }, MADE, { ...place, seat: place.seat - y }, { ...opts, sides: [side], latency }), a = one(body.channel, 0.02), at = Math.round((s.thenAt ?? 0) * FS), all = new Float32Array(a.length + at)
      all.set(a); if (at) one(1, 0.02 + lag).forEach((v, i) => { all[at + i] += v })
      raw = Buffer.from(all.buffer); status = { ...s, state: 'done', id: ++id, progress: 1, error: '' }
      return json(status)
    }
    if (path === '/api/measure') return json(status)
    if (path === '/api/measure/recording') return route.fulfill({ body: raw, contentType: 'application/octet-stream' })
    if (path === '/api/eq') return json({ global: [], channels: [[], []], trimDb: 0, room: { global: [], channels: [[], []], trimDb: 0, on: true, label: '' }, numChannels: 2, preset: '' })
    const listening = { now: 'loudspeakers', headphones: { device: 'phones', deviceName: '', label: '' }, loudspeakers: { device: 'mon', deviceName: '', label: '' } }
    if (path === '/api/output-profile') return json({ device: 'mon', preset: '', listening })
    if (path === '/api/output-devices') return json({ current: 'mon', devices: [{ uid: 'mon', name: 'Desk speakers', channels: 2 }] })
    if (path === '/api/input-devices') return json({ current: '', active: false, devices: [{ uid: 'umik', name: 'UMIK-1', inputChannels: 1 }] })
    if (path === '/api/audio-settings') return json({ sampleRate: 48000, bufferSize: 512, sampleRates: [48000], bufferSizes: [512] })
    return json({})
  })
  await page.goto('/'); await page.waitForLoadState('networkidle')
  await page.getByRole('navigation', { name: 'View' }).getByRole('button', { name: 'Measure', exact: true }).click()
}
export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' })
export const measure = (page: Page, name: string) => page.getByLabel(`${name} in cm`, { exact: true })
export async function type(page: Page, name: string, v: number) { await measure(page, name).fill(`${v}`); await page.keyboard.press('Enter') }
export async function toTheCheck(page: Page, place = HERE) {
  await button(page, 'Setup assistant').click()
  for (const [label, v] of [['Length', 520], ['Width', 410], ['Wall to front of the loudspeakers', place.wall], ['Between the loudspeakers', place.base], ['Left wall to left loudspeaker', place.left], ['Loudspeakers to your ears', place.seat], ['Height of the loudspeakers', place.high], ['Height of your ears', place.ear]] as const) await type(page, label, v)
  await button(page, 'Next: microphone').click()
  await page.getByLabel('Measurement microphone').selectOption('umik')
  await button(page, 'Next: check the placement').click()
}
