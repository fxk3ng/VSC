// AutoEq headphone catalog: parametric-EQ profiles harvested from the AutoEq
// project (https://github.com/jaakkopasanen/AutoEq, MIT), spanning every
// measurement source (oratory1990, crinacle, Rtings, Super Review, …) so
// headphones missing from any single source are still covered. VSC comes with the
// list as scripts/build-autoeq-catalog.mjs has collected it; "Update list" collects
// it again and keeps it in this browser.

import { github } from './api'
import { Band, FilterType, intToType } from './dsp'

// The bundled snapshot ships as a static asset (public/autoeqCatalog.json) and
// is fetched at runtime, keeping the ~2 MB dataset out of the JS bundle.
const CATALOG_URL = 'autoeqCatalog.json'   // relative to the app base (served from public/)
export const EMPTY_CATALOG: AutoEqCatalog = { generatedAt: '', count: 0, models: [] }

export type AutoEqFilter = [type: number, fc: number, gain: number, q: number]
export type AutoEqModel = {
  n: string      // model name, e.g. "Apple AirPods Pro"
  src: string    // measurement source, e.g. "crinacle"
  rig: string    // measurement rig (may be empty), e.g. "Bruel & Kjaer 5128"
  cat: string    // over-ear | in-ear | earbud | ''
  pre: number    // AutoEq preamp (dB), applied as the rack's trim
  f: AutoEqFilter[]
}
export type AutoEqCatalog = { generatedAt: string; count: number; models: AutoEqModel[] }

const LS_KEY = 'vsc.autoeqCatalog'
const REPO = 'jaakkopasanen/AutoEq'
const CATS = ['over-ear', 'in-ear', 'earbud']

const TYPE: Record<string, number> = { PK: 0, LS: 1, LSC: 1, HS: 2, HSC: 2, LPQ: 3, HPQ: 4, NO: 5 }
const FILTER_RE =
  /Filter\s+\d+:\s+ON\s+(\w+)\s+Fc\s+([\d.]+)\s+Hz(?:\s+Gain\s+([-+]?[\d.]+)\s+dB)?\s+Q\s+([\d.]+)/i

// `unknown` counts the filters that VSC does not have.
export function parseParametricEq(text: string, gainDigits = 1): { pre: number; f: AutoEqFilter[]; unknown: number } {
  let unknown = 0
  const unit = 10 ** gainDigits
  const pre = Number(/Preamp:\s+([-+]?[\d.]+)\s+dB/i.exec(text)?.[1] ?? 0)
  const f: AutoEqFilter[] = []
  for (const line of text.split('\n')) {
    const m = FILTER_RE.exec(line)
    if (!m) { if (/^\s*Filter\s+\d+:\s+ON\b/i.test(line)) unknown++; continue }
    const t = TYPE[m[1].toUpperCase()]
    if (t === undefined) { unknown++; continue }
    f.push([t, Math.round(+m[2]), Math.round(+(m[3] ?? 0) * unit) / unit, Math.round(+m[4] * 100) / 100])
  }
  return { pre: Math.round(pre * 10) / 10, f, unknown }
}

function classify(mid: string): { cat: string; rig: string } {
  const low = mid.toLowerCase()
  const cat = CATS.find((c) => low.includes(c)) ?? ''
  let rig = mid
  for (const c of CATS) rig = rig.replace(new RegExp(c, 'i'), '')
  return { cat, rig: rig.replace(/\s+/g, ' ').trim() }
}

// Human-readable label distinguishing same-name variants across sources/rigs.
export const modelLabel = (m: AutoEqModel) =>
  `${m.n} · ${m.src}${m.rig ? ` (${m.rig})` : ''}`
// Lowercased haystack for the search box (name + source + rig).
export const modelSearchText = (m: AutoEqModel) =>
  `${m.n} ${m.src} ${m.rig}`.toLowerCase()

// Convert a correction into EQ bands (LFO off, all enabled). The
// preamp, which keeps the boosts from clipping, goes into the rack's trimDb.
export function modelToBands(m: AutoEqModel, mkId: () => number): Band[] {
  return m.f.map(([type, fc, gain, q]) => ({
    id: mkId(),
    type: intToType(type) as FilterType,
    frequency: fc, gainDb: gain, q, enabled: true,
    lfoOn: false, lfoRateHz: 1, lfoDepth: 0.5, lfoShape: 'sine' as const,
  }))
}

// ---- where the list comes from ---------------------------------------------
// Prefer the one that was updated here; otherwise the one VSC came with.
export async function loadCatalog(): Promise<AutoEqCatalog> {
  try {
    const kept = JSON.parse(localStorage.getItem(LS_KEY) ?? '') as AutoEqCatalog
    if (kept?.models?.length) return kept
  } catch { /* none, or damaged */ }
  try {
    const c = await (await fetch(CATALOG_URL)).json() as AutoEqCatalog
    if (c?.models?.length) return c
  } catch { /* see EMPTY_CATALOG */ }
  return EMPTY_CATALOG
}

type Tree = { tree: { path: string; sha: string; type: string }[]; truncated?: boolean }
async function ghTree(sha: string, recursive = false): Promise<Tree> {
  const r = await github(`https://api.github.com/repos/${REPO}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`)
  const d = r.ok ? await r.json() as Tree : null
  if (!d?.tree || d.truncated) throw new Error('GitHub did not send the whole list')
  return d
}

// Collects every source from GitHub again, as the build script does. A list with holes
// is worse than an old one, so it is all or nothing. onProgress: files read, of how many.
const AT_ONCE = 16
export async function updateCatalog(onProgress?: (done: number, total: number) => void): Promise<AutoEqCatalog> {
  const results = (await ghTree('master')).tree.find((e) => e.path === 'results')?.sha
  if (!results) throw new Error('the list was not found')

  const profiles: { src: string; model: string; cat: string; rig: string; rawPath: string }[] = []
  for (const s of (await ghTree(results)).tree.filter((e) => e.type === 'tree'))
    for (const e of (await ghTree(s.sha, true)).tree) {
      if (e.type !== 'blob' || !e.path.endsWith('ParametricEQ.txt')) continue
      const parts = e.path.split('/')
      profiles.push({ src: s.path, model: parts[parts.length - 2], ...classify(parts.slice(0, -2).join(' ')), rawPath: `${s.path}/${e.path}` })
    }

  const models: AutoEqModel[] = []
  let next = 0, done = 0, gone = 0, stopped = false
  const work = async () => {
    try {
      while (next < profiles.length && !stopped) {
        const { rawPath, model, ...p } = profiles[next++], r = await github(`https://raw.githubusercontent.com/${REPO}/master/results/${encodeURI(rawPath)}`)
        const { pre, f } = r.ok ? parseParametricEq(await r.text()) : { pre: 0, f: [] }
        if (!r.ok) gone++
        if (f.length) models.push({ n: model, ...p, pre, f })
        if (!stopped) onProgress?.(++done, profiles.length)
      }
    } catch (x) { stopped = true; throw x }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
  if (!models.length || gone > profiles.length / 100) throw new Error('GitHub did not send the whole list')      // a few are links that lead nowhere

  models.sort((a, b) => a.n.localeCompare(b.n) || a.src.localeCompare(b.src))
  const catalog: AutoEqCatalog = { generatedAt: new Date().toISOString().slice(0, 10), count: models.length, models }
  try { localStorage.setItem(LS_KEY, JSON.stringify(catalog)) } catch { /* too large for this browser: until the page is closed */ }
  return catalog
}
