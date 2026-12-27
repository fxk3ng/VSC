// Loudspeaker corrections from Spinorama (https://github.com/spinorama-org/spinorama):
// computed from anechoic measurements of about 1,100 loudspeakers. Its data may
// not be used commercially (CC BY-NC-SA 4.0), so VSC ships none of it: the list
// of names is loaded when the user asks for it, and a correction when it is
// chosen. Both are then kept in this browser.
import { AutoEqModel, parseParametricEq } from './autoeq'
import { Band, responseDb } from './dsp'

const REPO = 'spinorama-org/spinorama'
const RAW = `https://raw.githubusercontent.com/${REPO}/main/datas/eq`
const LIST_KEY = 'vsc.loudspeakers', EQ_KEY = 'vsc.loudspeakerEq'

export type Loudspeaker = { n: string; files: string[] }        // files: best first
export type LoudspeakerList = { generatedAt: string; models: Loudspeaker[] }
export const NO_LOUDSPEAKERS: LoudspeakerList = { generatedAt: '', models: [] }

const read = <T,>(key: string, none: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? '') ?? none } catch { return none } }
const write = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)) } catch { /* loaded again next time */ } }

export const storedLoudspeakers = () => { const l = read(LIST_KEY, NO_LOUDSPEAKERS); return l.models?.length ? l : NO_LOUDSPEAKERS }

async function get(url: string) {
  const r = await fetch(url).catch(() => { throw new Error('GitHub cannot be reached') })
  if (r.status === 403 || r.status === 429) throw new Error('GitHub allows no more requests for now, try again in an hour')
  if (!r.ok && r.status !== 404) throw new Error(`GitHub answered ${r.status}`)
  return r
}

// iir.txt is the one its makers recommend. Files for hardware graphic
// equalisers are left out.
const rank = (f: string) => { const i = ['iir.txt', 'iir-autoeq.txt', 'iir-autoeq-score.txt', 'iir-autoeq-lw.txt'].indexOf(f); return i < 0 ? 9 : i }

export async function fetchLoudspeakers(): Promise<LoudspeakerList> {
  const r = await get(`https://api.github.com/repos/${REPO}/git/trees/main:datas%2Feq?recursive=1`)
  const d = r.ok ? await r.json() as { tree?: { path: string; type: string }[] } : {}
  const files = new Map<string, string[]>()
  for (const e of d.tree ?? []) {
    const [n, f, more] = e.path.split('/')
    if (e.type !== 'blob' || more || !/^iir.*\.txt$/.test(f ?? '') || /dbx|denon/.test(f)) continue
    files.set(n, [...(files.get(n) ?? []), f])
  }
  if (!files.size) throw new Error('the list was not found')
  const list = { generatedAt: new Date().toISOString().slice(0, 10),
    models: [...files].map(([n, f]) => ({ n, files: f.sort((a, b) => rank(a) - rank(b)) })).sort((a, b) => a.n.localeCompare(b.n)) }
  write(LIST_KEY, list)
  return list
}

// Headroom from the curve itself: some files state too little. In 0.1 dB steps, rounded away from clipping.
export const peakDb = (f: AutoEqModel['f']) => {
  const bands = f.map(([type, frequency, gainDb, q]) => ({ type: (['peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch'] as const)[type], frequency, gainDb, q, enabled: true }) as Band)
  const at = Array.from({ length: 1000 }, (_, i) => 20 * Math.pow(1000, i / 999))
  return Math.max(0, ...[44100, 48000, 96000, 192000].flatMap((fs) => responseDb(bands, at, fs)))    // the top octave depends on the rate
}

export function parseLoudspeaker(n: string, text: string): AutoEqModel {
  const { pre, f, unknown } = parseParametricEq(text, 2)
  if (unknown || f.some(([, , , q]) => q > 18)) throw new Error(`The correction for ${n} needs a filter that VSC does not have.`)
  if (!f.length) throw new Error(`There is no correction for ${n}.`)
  const by = /computed from (.+?) data/.exec(text)?.[1].replace(/^Vendors-.*/, 'maker’s data').replace('ErinsAudioCorner', "Erin's Audio Corner").replace(/^Misc$/, '')
  return { n, src: 'Spinorama', rig: by ?? '', cat: 'loudspeaker', pre: Math.min(pre, -Math.ceil(peakDb(f) * 10 - 0.02) / 10), f }
}

export async function fetchLoudspeaker(s: Loudspeaker): Promise<AutoEqModel> {
  const kept = read<Record<string, AutoEqModel>>(EQ_KEY, {})
  const url = (f: string) => `${RAW}/${encodeURIComponent(s.n)}/${encodeURIComponent(f)}`
  try {
    for (const f of s.files) {
      let r = await get(url(f))
      let text = r.ok ? await r.text() : ''
      // A link in the repository arrives as the name of the file it points to.
      const to = /^(?:\.\/)?([\w.-]+\.txt)\s*$/.exec(text)?.[1]
      if (to) { r = await get(url(to)); text = r.ok ? await r.text() : '' }
      if (!text) continue
      const m = parseLoudspeaker(s.n, text)
      write(EQ_KEY, { ...kept, [s.n]: m })
      return m
    }
  } catch (e) {
    if (kept[s.n] && !/^The/.test((e as Error).message)) return kept[s.n]      // offline: as last time
    throw e
  }
  throw new Error(`There is no correction for ${s.n}.`)
}
