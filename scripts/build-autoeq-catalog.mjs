#!/usr/bin/env node
// Harvest ALL parametric-EQ profiles from the AutoEq project
// (https://github.com/jaakkopasanen/AutoEq, MIT) into a compact JSON catalog
// bundled by the web UI. Run: `node scripts/build-autoeq-catalog.mjs`
//
// The full catalog spans every measurement source (oratory1990, crinacle,
// Rtings, Super Review, …) so headphones missing from oratory1990 — e.g. the
// Apple AirPods Pro — are still covered. Each model is tagged with its source
// and measurement rig so same-name variants stay distinguishable.
//
// Output: webui/public/autoeqCatalog.json (served as a static asset, fetched at
// runtime by the web UI so the ~2 MB dataset stays out of the JS bundle)
//   { generatedAt, count, models: [ { n, src, rig, cat, pre, f:[[type,fc,gain,q],…] } ] }
//   type: 0 peaking · 1 lowshelf · 2 highshelf  (matches dsp.ts TYPE_ORDER)

import { writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const REPO = 'jaakkopasanen/AutoEq'
const API = `https://api.github.com/repos/${REPO}/git/trees`
const RAW = `https://raw.githubusercontent.com/${REPO}/master/results`
const CONCURRENCY = 16
const CATS = ['over-ear', 'in-ear', 'earbud']

const TYPE = { PK: 0, LS: 1, LSC: 1, HS: 2, HSC: 2 }
const FILTER_RE =
  /Filter\s+\d+:\s+ON\s+(PK|LSC?|HSC?)\s+Fc\s+([\d.]+)\s+Hz\s+Gain\s+(-?[\d.]+)\s+dB\s+Q\s+([\d.]+)/i

export function parseParametricEq(text) {
  const pre = Number(/Preamp:\s+(-?[\d.]+)\s+dB/i.exec(text)?.[1] ?? 0)
  const f = []
  for (const line of text.split('\n')) {
    const m = FILTER_RE.exec(line)
    if (!m) continue
    const t = TYPE[m[1].toUpperCase()]
    if (t === undefined) continue
    f.push([t, Math.round(+m[2]), Math.round(+m[3] * 10) / 10, Math.round(+m[4] * 100) / 100])
  }
  return { pre: Math.round(pre * 10) / 10, f }
}

// From the folder(s) between a source and the model, derive category + rig name.
// "Bruel & Kjaer 5128 in-ear" → { cat:'in-ear', rig:'Bruel & Kjaer 5128' }
// "over-ear" → { cat:'over-ear', rig:'' } · "711" → { cat:'', rig:'711' }
function classify(mid) {
  const low = mid.toLowerCase()
  const cat = CATS.find((c) => low.includes(c)) ?? ''
  let rig = mid
  for (const c of CATS) rig = rig.replace(new RegExp(c, 'i'), '')
  return { cat, rig: rig.replace(/\s+/g, ' ').trim() }
}

async function ghJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'vsc-autoeq-harvester' } })
  if (!r.ok) throw new Error(`${r.status} ${r.statusText} for ${url}`)
  return r.json()
}

// Walk every source folder under results/ (one recursive tree call each — well
// under GitHub's truncation limit and its 60 req/h unauthenticated cap).
async function listAllProfiles() {
  const root = await ghJson(`${API}/master`)
  const resultsSha = root.tree.find((e) => e.path === 'results')?.sha
  const results = await ghJson(`${API}/${resultsSha}`)
  const sources = results.tree.filter((e) => e.type === 'tree')

  const all = []
  for (const s of sources) {
    const tree = await ghJson(`${API}/${s.sha}?recursive=1`)
    if (tree.truncated) console.warn(`\n  WARN: ${s.path} tree truncated — some models skipped`)
    for (const e of tree.tree) {
      if (e.type !== 'blob' || !e.path.endsWith('ParametricEQ.txt')) continue
      const parts = e.path.split('/')
      const model = parts[parts.length - 2]
      const { cat, rig } = classify(parts.slice(0, -2).join(' '))
      all.push({ src: s.path, model, cat, rig, rawPath: `${s.path}/${e.path}` })
    }
    process.stdout.write(`\r  enumerated ${all.length} profiles … (${s.path})`.padEnd(70))
  }
  process.stdout.write('\n')
  return all
}

async function pool(items, worker) {
  const out = new Array(items.length)
  let i = 0, done = 0
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length) {
      const idx = i++
      out[idx] = await worker(items[idx])
      if (++done % 100 === 0 || done === items.length)
        process.stdout.write(`\r  fetched ${done}/${items.length}`)
    }
  }))
  process.stdout.write('\n')
  return out
}

async function main() {
  console.log('Enumerating all AutoEq sources…')
  const profiles = await listAllProfiles()
  console.log(`  ${profiles.length} profiles across all sources`)

  console.log('Fetching parametric-EQ files…')
  const models = (await pool(profiles, async (p) => {
    const text = await (await fetch(`${RAW}/${encodeURI(p.rawPath)}`)).text()
    const { pre, f } = parseParametricEq(text)
    if (!f.length) return null
    return { n: p.model, src: p.src, rig: p.rig, cat: p.cat, pre, f }
  })).filter(Boolean).sort((a, b) => a.n.localeCompare(b.n) || a.src.localeCompare(b.src))

  const catalog = { generatedAt: new Date().toISOString().slice(0, 10), count: models.length, models }

  const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'webui', 'public')
  await mkdir(outDir, { recursive: true })
  const outFile = join(outDir, 'autoeqCatalog.json')
  const json = JSON.stringify(catalog)
  await writeFile(outFile, json)
  console.log(`Wrote ${models.length} models → ${outFile} (${(json.length / 1024 / 1024).toFixed(2)} MB)`)
}

main().catch((e) => { console.error('\n' + e.message); process.exit(1) })
