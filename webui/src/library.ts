import { useEffect, useRef, useState } from 'react'
import type { Shot, Target } from './measure'
import { FAILED, NO_ANSWER } from './api'
import { alike, Own, useNews } from './sync'
import { oldMeasurements } from './oldStore'
import { BASS, Place, ROOM, Room, Trial } from './placement'
import { Amounts, BANDS, THINGS } from './reverb'
import { cornersOf, sound } from './roomShape'
import { NAMES, Role } from './speakerSetup'

// Stored measurements. The engine keeps one file for each (engine/Source/
// MeasurementStore.h) with the recordings and everything that was set for them.

export type Shots = Record<string, Shot>          // key: "x,y:channel", x and y in cm from the centre. channel: 0 left, 1 right, or the place in `who`
export type Who = { role: Role; channel: number }  // one of several loudspeakers, and the channel of the output it was on, from 1
export type Curve = { id: string; name: string; target: Target }
export const BUILT_IN: Curve[] = [
  { id: 'flat', name: 'Flat', target: { slope: 0, bass: 0 } },
  { id: 'neutral', name: 'Neutral', target: { slope: -0.5, bass: 0 } },
  { id: 'warm', name: 'Warm', target: { slope: -0.9, bass: 3 } },
]
// What a correction is made with. It can be changed long after the measurement.
export type Tune = { gateMs: number; cycles: number; maxBoost: number; bands: number; from: number; to: number; curve: string
  split: number; roomBoost: number; roomBands: number; apart: boolean
  near: number; cross: number; way: string }                          // several loudspeakers: cm from the first one to the microphone, the crossover (0: as proposed), and how the subwoofers work together
export const TUNE: Tune = { gateMs: 8, cycles: 3, maxBoost: 6, bands: 10, from: 20, to: 20000, curve: 'neutral', split: 300, roomBoost: 3, roomBands: 8, apart: true, near: 200, cross: 0, way: 'same' }
export type Info = {
  date: string; loudspeaker: string; output: string; mic: string      // output: device, and "#3" for the pair 3/4
  cal: { name: string; db: number[] } | null
  cols: number; rows: number; step: number
  places: string[]; without: string[]                                 // "x,y": measured everywhere, and left out of the correction
  tune: Tune
  who: Who[]                                                          // empty: just left and right
}
export type Item = { name: string; info: Info }

// A file can come from anywhere, so every value is checked.
const like = <T extends object>(x: any, none: T): T => Object.fromEntries(Object.entries(none).map(([k, v]) => [k, typeof x?.[k] === typeof v && (typeof v !== 'number' || Number.isFinite(x[k])) ? x[k] : v])) as T
// The same limits as the fields have: a damaged file must not keep the page busy for minutes.
const LIMITS: Partial<Record<string, [number, number]>> = { cols: [1, 5], rows: [1, 5], step: [2, 100], gateMs: [2, 40], cycles: [3, 15], maxBoost: [0, 12], bands: [1, 16], from: [20, 1000], to: [1000, 20000],
  split: [20, 800], roomBoost: [0, 9], roomBands: [1, 16], near: [10, 2000], cross: [0, 200] }
const within = <T extends object>(x: T): T => Object.fromEntries(Object.entries(x).map(([k, v]) => { const l = LIMITS[k]; return [k, l ? Math.max(l[0], Math.min(l[1], v)) : v] })) as T
const texts = (x: any): string[] => (Array.isArray(x) ? x.filter((v) => typeof v === 'string') : [])
export const infoFrom = (x: any): Info => ({
  ...within(like(x, { date: '', loudspeaker: '', output: '', mic: '', cols: 3, rows: 3, step: 15 })),
  cal: Array.isArray(x?.cal?.db) && x.cal.db.every(Number.isFinite) ? { name: String(x.cal.name ?? ''), db: x.cal.db } : null,
  places: texts(x?.places), without: texts(x?.without), tune: within(like(x?.tune, TUNE)),
  who: Array.isArray(x?.who) && x.who.length <= 16 && x.who.every((w: any) => typeof w?.role === 'string' && w.role in NAMES && w.channel > 0) ? x.who.map((w: any): Who => ({ role: w.role, channel: +w.channel })) : [],
})
// The room of an output, where things stand in it, and what was measured at the seat. Last one: how they stand now.
// things: furniture that is being tried out, for the measurement `of`; without it, what is proposed.
export type Stand = { room: Room; place: Place | null; trials: Trial[]; things?: { of: string; a: Amounts } }
const PLACE: Place = { wall: 0, left: 0, base: 0, seat: 0, high: 0, ear: 0 }
const roomFrom = (x: any): Room => {
  const r = { ...like(x, ROOM), corners: Array.isArray(x?.corners) && x.corners.length && sound(x.corners) ? x.corners : [] }, c = cornersOf(r)
  return { ...r, width: Math.max(...c.map((p) => p[0])), length: Math.max(...c.map((p) => p[1])) }
}
const amountsFrom = (x: any): Amounts => Object.fromEntries(THINGS.flatMap((q) => (x?.[q.kind] > 0 && x[q.kind] <= q.most ? [[q.kind, x[q.kind]]] : [])))
export const standFrom = (x: any): Stand => ({
  room: roomFrom(x?.room), place: x?.place?.base > 0 && x.place.seat > 0 ? like(x.place, PLACE) : null,
  trials: (Array.isArray(x?.trials) ? x.trials : []).filter((t: any) => t?.place?.base > 0 && t.place.seat > 0 && Array.isArray(t.bass) && t.bass.length === 3 && t.bass.every((c: any) => Array.isArray(c) && c.length === BASS.length && c.every(Number.isFinite)))
    .map((t: any): Trial => ({ ...like(t, { date: '', mic: '', later: 0, louder: 0 }), place: like(t.place, PLACE), bass: t.bass, early: (Array.isArray(t.early) ? t.early : []).filter((v: any) => [v?.side, v?.ms, v?.db].every(Number.isFinite)),
      ...(Array.isArray(t.rt) && t.rt.length === BANDS.length && t.rt.every((v: any) => v >= 0 && v < 20) && { rt: t.rt }) })),
  ...(typeof x?.things?.of === 'string' && { things: { of: x.things.of, a: amountsFrom(x.things.a) } }),
})
const curvesFrom = (x: any): Curve[] => (Array.isArray(x) ? x : []).filter((c) => typeof c?.id === 'string' && typeof c.name === 'string' && Number.isFinite(c.target?.slope) && Number.isFinite(c.target?.bass))

const MAGIC = 'VSCM1\n'
export function pack(info: Info, shots: Shots): Uint8Array<ArrayBuffer> {
  const all = Object.entries(shots)
  const head = new TextEncoder().encode(`${MAGIC}${JSON.stringify({ info, shots: all.map(([key, { ir, noise, ...s }]) => ({ ...s, key, ir: ir.length, noise: noise.length })) })}\n`)
  const out = new Uint8Array(head.length + 4 * all.reduce((n, [, s]) => n + s.ir.length + s.noise.length, 0))
  out.set(head)
  let at = head.length
  for (const [, s] of all) for (const x of [s.ir, s.noise]) { out.set(new Uint8Array(x.buffer, x.byteOffset, x.byteLength), at); at += x.byteLength }
  return out
}
export function unpack(data: ArrayBuffer): { info: Info; shots: Shots } {
  const bytes = new Uint8Array(data), end = bytes.indexOf(10, MAGIC.length)
  const wrong = () => new Error('This is not a VSC measurement, or it is damaged.')
  if (end < 0 || new TextDecoder().decode(bytes.subarray(0, MAGIC.length)) !== MAGIC) throw wrong()
  let at = end + 1
  const shots: Shots = {}
  try {
    const head = JSON.parse(new TextDecoder().decode(bytes.subarray(MAGIC.length, end)))
    const take = (n: number) => { const x = data.slice(at, at + 4 * n); at += 4 * n; if (x.byteLength !== 4 * n) throw wrong(); return new Float32Array(x) }
    for (const { key, ir, noise, ...s } of head.shots) {
      const shot = { ...like(s, { rate: 0, direct: 0, peak: 0, snrDb: 0, distortion: 0, at: 0, lag: 0 }), ir: take(ir), noise: take(noise) }
      if (!/^-?[\d.]+,-?[\d.]+:\d{1,2}$/.test(key) || shot.rate < 8000) throw wrong()
      shots[key] = shot
    }
    return { info: infoFrom(head.info), shots }
  } catch { throw wrong() }
}

const ask = async (path: string, body?: unknown, more: RequestInit = {}) => {
  const raw = body instanceof Uint8Array
  const r = await fetch(`/api/measurements${path}`, body === undefined ? more : { method: 'POST', headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }, body: raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body), ...more })
    .catch(() => { throw new Error(NO_ANSWER) })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? FAILED)
  return r
}

export type Guide = { step: number; shots?: Shots; name?: string; plan?: Place }    // shots: of the last look at the seat. plan: where things are being moved to
export function useLibrary() {
  const [items, setItems] = useState<Item[]>([])
  const [curves, setCurves] = useState<Curve[]>([])
  const [stands, setStands] = useState<Record<string, Stand>>({})
  const [guide, setGuide] = useState<Guide | null>(null)                                // the assistant stays where it was while another view is open
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const files = useRef(new Map<string, { date: string; shots: Promise<Shots> }>())
  const waiting = useRef(new Map<string, number>()), now = useRef(items)
  now.current = items
  const put = (f: (l: Item[]) => Item[]) => { now.current = f(now.current).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })); setItems(now.current) }
  const failed = (x: unknown) => setError((x as Error).message)

  const [own] = useState(() => new Own()), tell = (...a: Parameters<typeof ask>) => own.run(ask(...a))
  const takeAll = (d: any) => {
    // What was changed here a moment ago is newer than the answer.
    put((old) => (Array.isArray(d.items) ? d.items : []).map((i: any) => { const was = old.find((o) => o.name === i.name), item = { name: String(i.name), info: infoFrom(i.info) }; return was && (waiting.current.has(i.name) || alike(was, item)) ? was : item }))
    setCurves((old) => { const c = curvesFrom(d.curves); return alike(old, c) ? old : c }); setReady(true)
    setStands((old) => ({ ...Object.fromEntries(Object.entries(d.rooms ?? {}).map(([k, v]) => [k, standFrom(v)])), ...Object.fromEntries([...rooms.current.keys()].map((k) => [k, old[k]])) }))
  }
  const refresh = () => ask('').then((r) => r.json()).then(takeAll)
  // How often another device has changed a measurement or a curve: what follows from it is up to that one.
  const [takenOver, setTakenOver] = useState(0), shown = useRef(curves)
  shown.current = curves
  useNews<any>('measurements', '/api/measurements', own, (d) => {
    const was = now.current; takeAll(d)
    if (was.length !== now.current.length || was.some((i, k) => i !== now.current[k]) || !alike(shown.current, curvesFrom(d.curves))) setTakenOver((n) => n + 1)
  })
  const shotsOf = (name: string): Promise<Shots> => {
    const date = now.current.find((i) => i.name === name)?.info.date ?? '', known = files.current.get(name)
    if (known?.date === date) return known.shots
    const shots = ask(`/file?name=${encodeURIComponent(name)}`).then((r) => r.arrayBuffer()).then((b) => unpack(b).shots)
    shots.catch((x) => { failed(x); files.current.delete(name) })
    files.current.set(name, { date, shots }); return shots
  }
  const free = (name: string) => {
    const taken = (n: string) => now.current.some((i) => i.name.toLowerCase() === n.toLowerCase())
    if (!taken(name)) return name
    const stem = name.replace(/ \d+$/, ''); let n = 2; while (taken(`${stem} ${n}`)) n++
    return `${stem} ${n}`
  }
  // Returns the name it got: some characters cannot be in a file name.
  const store = async (name: string, info: Info, shots: Shots, replace = false): Promise<string> => {
    const { name: got } = await (await tell(`/file?name=${encodeURIComponent(name)}${replace ? '&replace=1' : ''}`, pack(info, shots))).json()
    files.current.set(got, { date: info.date, shots: Promise.resolve(shots) })
    put((l) => [...l.filter((i) => i.name !== got), { name: got, info }]); return got
  }
  const send = (name: string, more?: RequestInit) => {
    window.clearTimeout(waiting.current.get(name)); waiting.current.delete(name)
    const i = now.current.find((x) => x.name === name)
    return i ? tell('/info', i, more).then(() => {}, failed) : Promise.resolve()
  }
  // Heard at once, stored when it rests.
  const change = (name: string, patch: Partial<Omit<Info, 'tune'>> & { tune?: Partial<Tune> }) => {
    put((l) => l.map((i) => (i.name === name ? { name, info: { ...i.info, ...patch, tune: { ...i.info.tune, ...patch.tune } } } : i)))
    window.clearTimeout(waiting.current.get(name))
    waiting.current.set(name, window.setTimeout(() => send(name), 600))
  }
  const rename = async (name: string, to: string): Promise<string | null> => {
    try {
      if (waiting.current.has(name)) await send(name)
      const { name: got } = await (await tell('/rename', { name, to })).json()
      const file = files.current.get(name); files.current.delete(name); if (file) files.current.set(got, file)
      put((l) => l.map((i) => (i.name === name ? { ...i, name: got } : i))); setError(''); return got
    } catch (x) { failed(x); return null }
  }
  const remove = (name: string) => {
    window.clearTimeout(waiting.current.get(name)); waiting.current.delete(name)
    return tell('/delete', { name }).then(() => { files.current.delete(name); put((l) => l.filter((i) => i.name !== name)) }, failed)
  }
  const show = (name: string) => ask('/show', { name }).then(() => setError(''), failed)
  const importFile = async (f: File): Promise<string | null> => {
    try { const { info, shots } = unpack(await f.arrayBuffer()); const got = await store(free(f.name.replace(/\.vscm$/i, '')), info, shots); setError(''); return got } catch (x) { failed(x); return null }
  }
  const rooms = useRef(new Map<string, { timer: number; send: (more?: RequestInit) => void }>())       // not stored yet
  const setStand = (output: string, stand: Stand) => {
    setStands((o) => ({ ...o, [output]: stand }))
    if (!output) return                                                                // no output is open: kept until there is one
    window.clearTimeout(rooms.current.get(output)?.timer)
    const send = (more?: RequestInit) => { rooms.current.delete(output); tell('/room', { output, room: stand }, more).catch(failed) }
    rooms.current.set(output, { timer: window.setTimeout(send, 600), send })
  }
  const saveCurves = (c: Curve[]) => { setCurves(c); tell('/curves', { curves: c }).catch(failed) }

  const moving = useRef(false)
  useEffect(() => {
    const start = async () => {
      await refresh()
      if (moving.current) return
      moving.current = true
      const devices = await fetch('/api/output-devices').then((r) => r.json()).then((d) => d.devices ?? [], () => [])
      const old = await oldMeasurements(devices)
      for (const i of old.items) { await store(free(i.name), i.info, i.shots); old.done(i.info.output) }
      if (old.curves.length) { const { curves: c } = await (await ask('')).json(); saveCurves([...curvesFrom(c), ...old.curves.filter((o) => !curvesFrom(c).some((x) => x.id === o.id))]); old.done('curves') }
    }
    start().catch(() => {})                                           // an engine that is not there is reported elsewhere
    const last = () => { for (const n of [...waiting.current.keys()]) send(n, { keepalive: true }); for (const r of [...rooms.current.values()]) { window.clearTimeout(r.timer); r.send({ keepalive: true }) } }
    window.addEventListener('pagehide', last)
    return () => window.removeEventListener('pagehide', last)
  }, [])

  return { items, curves, takenOver, ready, error, setError, refresh, shotsOf, free, store, change, rename, remove, show, importFile, saveCurves, stands, setStand, guide, setGuide }
}
export type Library = ReturnType<typeof useLibrary>

// What plays is known by its name: "<measurement>, <curve or room> · measured (3 positions)".
// While comparing without a correction it is one of these. A change by hand is noted at the end.
export const NONE = 'No correction', NO_ROOM = 'No room correction', CHANGED = ' · changed'
// The position in the middle comes first: where the head usually is.
export const centreOf = (places: string[]) => [...places].sort((a, b) => { const r = (p: string) => Math.hypot(...p.split(',').map(Number)); return r(a) - r(b) })[0]

export const baseOf = (label: string) => (label.endsWith(CHANGED) ? label.slice(0, -CHANGED.length) : label)
export const TAIL = / · measured \(\d+ positions?\)$/
export function measuredWith(label: string, items: Item[]): { item: Item; part: string } | null {
  if (!TAIL.test(label)) return null
  const item = items.filter((i) => label.startsWith(`${i.name}, `)).sort((a, b) => b.name.length - a.name.length)[0]
  return item ? { item, part: label.slice(item.name.length + 2).replace(TAIL, '') } : null
}
export const positions = (n: number) => `${n} position${n === 1 ? '' : 's'}`
export const when = (date: string) => { const d = new Date(date); return Number.isNaN(+d) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) }
