// Until 1.0 a measurement was kept in the window that made it, one for each
// output. These are moved to the library once; the old copy stays where it is.
import type { Shot, Target } from './measure'
import { BUILT_IN, Curve, Info, infoFrom, Shots, TUNE } from './library'

const all = () => new Promise<Record<string, Shots>>((ok) => {
  const open = indexedDB.open('vsc-measure', 1), found: Record<string, Shots> = {}
  open.onupgradeneeded = () => open.result.createObjectStore('shots')
  open.onerror = () => ok(found)
  open.onsuccess = () => {
    const t = open.result.transaction('shots', 'readonly'), c = t.objectStore('shots').openCursor()
    c.onsuccess = () => { const r = c.result; if (r) { found[String(r.key)] = r.value as Record<string, Shot>; r.continue() } }
    t.oncomplete = t.onerror = t.onabort = () => { open.result.close(); ok(found) }
  }
})

const MOVED = 'vsc.measure.moved'                    // what was moved already: outputs, and 'curves'
export async function oldMeasurements(devices: { uid: string; name: string }[]): Promise<{ items: { name: string; info: Info; shots: Shots }[]; curves: Curve[]; done: (what: string) => void }> {
  let s: any, moved: string[]
  try { moved = JSON.parse(localStorage.getItem(MOVED) ?? '[]'); s = JSON.parse(localStorage.getItem('vsc.measure') ?? '{}') } catch { return { items: [], curves: [], done: () => {} } }
  let curves: Curve[] = Array.isArray(s.own) ? s.own : []
  // The first version had one target only.
  const target = s.target as Target | undefined
  if (target && !s.curve) {
    const same = BUILT_IN.find((c) => c.target.slope === target.slope && c.target.bass === target.bass)
    if (same) s.curve = same.id; else { s.curve = 'own1'; curves = [...curves, { id: 'own1', name: 'Own', target }] }
  }
  if (s.split === undefined && s.cycles === 6) s.cycles = TUNE.cycles          // was for the bass, which the room stage looks at now
  const items = Object.entries(await all()).filter(([output, shots]) => !moved.includes(output) && Object.keys(shots ?? {}).length).map(([output, shots]) => {
    const [uid, pair] = output.split('#'), name = devices.find((d) => d.uid === uid)?.name ?? 'Loudspeakers'
    return { name: pair ? `${name} ${pair}-${+pair + 1}` : name, shots, info: infoFrom({ ...s, tune: s, output, loudspeaker: name, date: new Date().toISOString(), mic: '', places: placesOf(shots) }) }
  })
  return { items, curves: moved.includes('curves') ? [] : curves, done: (what) => { moved.push(what); try { localStorage.setItem(MOVED, JSON.stringify(moved)) } catch { /* then again next time */ } } }
}
export const placesOf = (shots: Shots) => {
  const keys = Object.keys(shots), channels = [...new Set(keys.map((k) => k.split(':')[1]))]
  return [...new Set(keys.map((k) => k.split(':')[0]))].filter((p) => channels.every((c) => shots[`${p}:${c}`]))
}
