import { useMemo, useState } from 'react'
import { modelLabel, modelSearchText } from './autoeq'
import { Btn } from './ui'
import { baseOf, CHANGED } from './library'
import type { Engine } from './useEngine'

const MAX_MODELS = 200   // the catalogue has thousands

// Corrections for headphones (built in) and for loudspeakers (loaded on demand).
export default function ModelSearch({ e }: { e: Engine }) {
  const [speaker, setSpeaker] = useState('')
  const { phones } = e, now = baseOf(e.activePreset)
  const text = phones ? e.hpFilter : speaker
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean)
  // Every word has to appear somewhere in model, source or rig, in any order.
  const found = useMemo(() => {
    const all: { label: string; load: () => void }[] = []
    if (!words.length) return all
    const match = (s: string) => words.every((w) => s.includes(w))
    if (phones) for (const m of e.catalog.models) { if (match(modelSearchText(m))) all.push({ label: modelLabel(m), load: () => { e.applyCorrection(m) } }) }
    else for (const s of e.speakers.models) if (match(s.n.toLowerCase())) all.push({ label: s.n, load: () => { e.applySpeaker(s) } })
    return all
  }, [text, phones, e.catalog, e.speakers, e.rackOut, e.listening.now])
  const what = phones ? 'headphones' : 'loudspeakers'
  const missing = phones ? !e.catalog.models.length : !e.speakers.models.length
  const inUse = (label: string) => (phones ? label === now : now.startsWith(`${label} · Spinorama`))
  // What is in use is always there, also before anything is typed.
  const fromHere = phones ? e.catalog.models.some((m) => modelLabel(m) === now) : now.includes(' · Spinorama')
  const tag = <span className="tag use">{e.activePreset.endsWith(CHANGED) ? 'In use, changed' : 'In use'}</span>
  return (<div className="search">
    {(phones || !missing) && <input className="field" style={{ width: '100%' }} placeholder={`Search your ${what}`} aria-label={`Search ${what}`} value={text} disabled={missing}
      onChange={(x) => (phones ? e.setHpFilter : setSpeaker)(x.target.value)} />}
    <ul className="list" aria-label={phones ? 'Headphones' : 'Loudspeakers'}>
      {fromHere && !words.length && <li><span className="item" aria-current="true">{now}</span>{tag}</li>}
      {!phones && missing && <li className="ask">
        <p>VSC can correct about 1,100 loudspeakers. The list is loaded from Spinorama on GitHub.</p>
        <Btn onClick={e.loadSpeakers} disabled={e.speakerBusy}>Load the list</Btn>
      </li>}
      {!missing && !words.length && <li className="item dim">Type a brand or a model, such as “{phones ? 'HD 650' : 'LS50'}”</li>}
      {!missing && words.length > 0 && !found.length && <li className="item dim">No match</li>}
      {found.slice(0, MAX_MODELS).map((m, i) => (
        <li key={i}><button type="button" className="item" aria-current={inUse(m.label) || undefined} disabled={!phones && e.speakerBusy} title="Load this correction" onClick={m.load}>{m.label}</button>{inUse(m.label) && tag}</li>
      ))}
      {found.length > MAX_MODELS && <li className="item dim">{found.length - MAX_MODELS} more, please refine the search</li>}
    </ul>
    <div className="line">
      <span className="dim grow" role="status">{phones ? e.updateMsg || (e.catalogMissing ? 'The list is not there. “Update list” gets it from GitHub.' : missing ? 'Loading the list…' : `${e.catalog.models.length} corrections, ${e.catalog.generatedAt}`)
        : e.speakerMsg || (missing ? '' : `${e.speakers.models.length} loudspeakers, ${e.speakers.generatedAt}`)}</span>
      {(phones || !missing) && <Btn look="small" onClick={phones ? e.doUpdateCatalog : e.loadSpeakers} disabled={phones ? e.updating : e.speakerBusy} title="Download the list again from GitHub">Update list</Btn>}
    </div>
    {!phones && <p className="hint">These correct the loudspeaker itself, not the room. Data: <a href="https://www.spinorama.org" target="_blank" rel="noreferrer">Spinorama</a>, not for commercial use (<a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="noreferrer">CC BY-NC-SA</a>).</p>}
  </div>)
}
