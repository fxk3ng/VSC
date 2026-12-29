import { useEffect, useState } from 'react'
import { dbToGain, gainDb } from './RoutingView'
import { NAMES, OFF_DB, Role } from './speakerSetup'
import { Btn, Check } from './ui'
import type { Engine } from './useEngine'
import { shortOf, Source, SOURCE_NAMES, SourceState } from './useSource'

// The format of what the apps play, above Routing, and the levels of its mix below.
const ORDERS: Record<string, string> = { smpte: 'Usual', film: 'Film', dts: 'DTS', wav: 'Windows' }
const list = (channels: string[]) => channels.map(shortOf).join(' ')

// Made as loud as another format, loud music can reach the limiter. The engine says so only for that moment.
export function useLimited(e: Engine) {
  const [full, setFull] = useState(0), limits = !e.feedback.active && e.feedback.reductionDb < -0.5
  useEffect(() => { if (limits) setFull(Date.now()) }, [e.feedback])
  useEffect(() => { if (!full) return; const t = setTimeout(() => setFull(0), 8000); return () => clearTimeout(t) }, [full])
  return !!full
}

export default function SourceBar({ e }: { e: Engine }) {
  const { state: s, change, said, error, clearError } = e.source, full = useLimited(e)
  return (<>
    <div className="tools source" role="group" aria-label="Input format">
      <label className="line" title="What your apps play into VSC, for example the mix of a DAW. Automatic: stereo, and films as they are"><b>Input format</b>
        <select className="field" value={s?.format ?? 'auto'} disabled={!s} onChange={(x) => change({ format: x.target.value })}>
          <option value="auto">Automatic</option>{(s?.formats ?? []).map((f) => <option key={f} value={f}>{f}</option>)}</select></label>
      <label className="line" title="What the channels of VSC carry, from 1 on. Compare it with the output of your app"><span>Channels</span>
        <select className="field order" value={s?.order ?? ''} disabled={!said} onChange={(x) => change({ order: x.target.value })}>
          {!said ? <option value={s?.order ?? ''}>As the app plays them</option> : <>
            {Object.entries(s!.orders).map(([k, c]) => <option key={k} value={k}>{ORDERS[k] ?? k}: {list(c)}</option>)}
            {s!.order === 'own' && <option value="own">Own: {list(s!.channels.flatMap((c) => c ?? []))}</option>}</>}</select></label>
      <Check on={!!s?.even} disabled={!said} onChange={(even) => change({ even })} title="The mix is as loud as the original on loudspeakers of its own. Measured as in ITU-R BS.1770">Same loudness</Check>
      <b className="db" title="What VSC adds for that right now">{said && s!.even && s!.evenDb !== undefined ? `${s!.evenDb > 0 ? '+' : ''}${s!.evenDb.toFixed(1)} dB` : ''}</b>
      <span className="hint" role="status">{said && full ? 'The loudest peaks get turned down now. Lower the volume a little.' : ''}</span>
    </div>
    {error && <div className="note" role="alert">{error} <Btn look="small" onClick={clearError}>OK</Btn></div>}
  </>)
}

// One crossing. Empty: not connected.
function Level({ db, own, name, onSet }: { db: number | null; own: boolean; name: string; onSet: (db: number | null) => void }) {
  const [text, setText] = useState<string | null>(null), shown = db === null ? '' : gainDb(Math.pow(10, db / 20))
  const commit = (t: string) => {
    if (!t.trim()) { if (db !== null) onSet(null); return }
    const g = dbToGain(t), v = g <= dbToGain(String(OFF_DB)) ? null : Math.round(200 * Math.log10(g)) / 10
    if (!isNaN(g) && t !== shown && v !== db) onSet(v)
  }
  return <input className={`field ${own ? 'own' : ''}`} value={text ?? shown} placeholder="–" aria-label={`${name} in dB`} title={`${name}${own ? '. Differs from the usual mix' : ''}`}
    onFocus={(x) => { setText(shown); x.currentTarget.select() }} onChange={(x) => setText(x.target.value)} onBlur={() => { if (text !== null) commit(text); setText(null) }}
    onKeyDown={(x) => { if (x.key === 'Enter') x.currentTarget.blur(); if (x.key === 'Escape') { setText(shown); setText(null) } }} />
}

export function MixTable({ s, change }: { s: SourceState; change: Source['change'] }) {
  const rows = s.to.flatMap((r, o) => (r ? [[r as Role, o] as const] : [])), cols = s.channels.flatMap((r, i) => (r ? [[r, i] as const] : []))
  return (
    <section className="panel mix" aria-label="Mix">
      <div className="line"><h3>Mix in dB</h3><span className="hint">{s.made.length ? `The upmix makes ${s.made.join(', ')}. ` : ''}An empty field is not connected.</span><span className="grow" />
        <Btn disabled={!Object.keys(s.own).length} onClick={() => change({ mix: null })} title="All levels as in the standards">Usual mix</Btn></div>
      <div className="scroll"><table>
        <thead><tr><th />{cols.map(([r, i]) => <th key={i} scope="col" title={`Channel ${i + 1}: ${SOURCE_NAMES[r]}`}>{shortOf(r)}</th>)}</tr></thead>
        <tbody>{rows.map(([to, o]) => <tr key={to}><th scope="row" title={NAMES[to]}>{to}</th>{cols.map(([from, i]) => <td key={i}>
          <Level db={s.mix[i]?.[o] ?? null} own={`${from}>${to}` in s.own} name={`${SOURCE_NAMES[from]} to ${NAMES[to].toLowerCase()}`} onSet={(db) => change({ level: { from, to, db } })} /></td>)}</tr>)}</tbody>
      </table></div>
    </section>
  )
}
