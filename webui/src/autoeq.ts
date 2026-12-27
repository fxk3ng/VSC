// AutoEq headphone catalog: parametric-EQ profiles harvested from the AutoEq
// project (https://github.com/jaakkopasanen/AutoEq, MIT), spanning every
// measurement source (oratory1990, crinacle, Rtings, Super Review, …) so
// headphones missing from any single source are still covered. Bundled offline
// and refreshable at runtime via the "Update" button.
//
// The bundled snapshot is produced by scripts/build-autoeq-catalog.mjs; the
// runtime updater below performs the identical harvest against GitHub and
// caches the result in localStorage (falling back to the bundled snapshot).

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

// ---- persistence ----------------------------------------------------------
// Prefer a locally-cached (updated) catalog; otherwise fetch the bundled asset.
export async function loadCatalog(): Promise<AutoEqCatalog> {
  try {
    const cached = localStorage.getItem(LS_KEY)
    if (cached) {
      const c = JSON.parse(cached) as AutoEqCatalog
      if (c?.models?.length) return c
    }
  } catch { /* corrupt cache → fall through to the bundled asset */ }
  try {
    const c = (await (await fetch(CATALOG_URL)).json()) as AutoEqCatalog
    if (c?.models?.length) return c
  } catch { /* asset missing/offline → empty catalog */ }
  return EMPTY_CATALOG
}
function saveCatalog(c: AutoEqCatalog) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(c)) } catch { /* quota — keep in memory */ }
}

// ---- runtime updater (same harvest as the build script) -------------------
async function ghTree(sha: string, recursive = false) {
  const url = `https://api.github.com/repos/${REPO}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`
  const r = await fetch(url)
  if (!r.ok) throw new Error(`GitHub API ${r.status} — ${r.status === 403 ? 'rate limited, try later' : r.statusText}`)
  return r.json() as Promise<{ tree: { path: string; sha: string; type: string }[]; truncated?: boolean }>
}

// Re-harvest every source from GitHub, cache it, and return it. onProgress is
// called with (fetched, total) as files stream in.
export async function updateCatalog(onProgress?: (done: number, total: number) => void): Promise<AutoEqCatalog> {
  const root = await ghTree('master')
  const resultsSha = root.tree.find((e) => e.path === 'results')?.sha
  if (!resultsSha) throw new Error('results/ not found in repo')
  const results = await ghTree(resultsSha)
  const sources = results.tree.filter((e) => e.type === 'tree')

  const profiles: { src: string; model: string; cat: string; rig: string; rawPath: string }[] = []
  for (const s of sources) {
    const tree = await ghTree(s.sha, true)
    for (const e of tree.tree) {
      if (e.type !== 'blob' || !e.path.endsWith('ParametricEQ.txt')) continue
      const parts = e.path.split('/')
      const { cat, rig } = classify(parts.slice(0, -2).join(' '))
      profiles.push({ src: s.path, model: parts[parts.length - 2], cat, rig, rawPath: `${s.path}/${e.path}` })
    }
  }

  const raw = `https://raw.githubusercontent.com/${REPO}/master/results`
  const models: (AutoEqModel | null)[] = new Array(profiles.length)
  let i = 0, done = 0
  const CONCURRENCY = 16
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < profiles.length) {
      const idx = i++
      const p = profiles[idx]
      const text = await (await fetch(`${raw}/${encodeURI(p.rawPath)}`)).text()
      const { pre, f } = parseParametricEq(text)
      models[idx] = f.length ? { n: p.model, src: p.src, rig: p.rig, cat: p.cat, pre, f } : null
      onProgress?.(++done, profiles.length)
    }
  }))

  const clean = (models.filter(Boolean) as AutoEqModel[])
    .sort((a, b) => a.n.localeCompare(b.n) || a.src.localeCompare(b.src))
  const catalog: AutoEqCatalog = {
    generatedAt: new Date().toISOString().slice(0, 10), count: clean.length, models: clean,
  }
  saveCatalog(catalog)
  return catalog
}
