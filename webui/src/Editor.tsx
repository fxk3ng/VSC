import { memo, useMemo } from 'react'
import EqPlot, { CURVES, Curve, dbText } from './EqPlot'
import { Band, FilterType, HAS_GAIN, LfoShape, LFO_SHAPE_LABEL, LFO_SHAPE_ORDER, TYPE_LABEL, TYPE_ORDER } from './dsp'
import { listsOf } from './Chain'
import { Assignable, MidiSpot } from './midi'
import { TOUCH, usePhone } from './phone'
import { Btn, Choice, Icon, NumField, Range } from './ui'
import { NAMES } from './speakerSetup'
import type { Engine } from './useEngine'

// Editing by hand: the curve and one strip for each band, for the stage that is
// open in the signal chain.

// One band as a channel strip. midi: the EQ and channel it is in, see midi.tsx
const EQS: Record<string, string> = { out: 'EQ', room: 'Room EQ', in: 'Microphone EQ' }
const Strip = memo(function Strip({ b, n, midi, sel, lfoRow, onSelect, onChange, onRemove }: {
  b: Band; n: number; midi: string; sel: boolean; lfoRow: boolean
  onSelect: (id: number) => void; onChange: (id: number, patch: Partial<Band>) => void; onRemove: (id: number) => void
}) {
  const set = (patch: Partial<Band>) => onChange(b.id, patch)
  const at = (g: number) => ((g + 24) / 48) * 100
  const gain = HAS_GAIN[b.type]
  const g = gain ? b.gainDb : 0, section = +midi.split(':')[1]
  return (
    <section className={`strip ${sel ? 'sel' : ''} ${b.enabled ? '' : 'off'}`} aria-label={`Band ${n}`} onClick={() => onSelect(b.id)} onFocus={() => onSelect(b.id)}>
      <div className="head">
        <strong>{n}</strong>
        <Btn look="small plain" aria-label={`Delete band ${n}`} title="Delete this band (undo brings it back)" onClick={(e) => { e.stopPropagation(); onRemove(b.id) }}><Icon name="close" /></Btn>
      </div>
      <select className="field" aria-label={`Band ${n} type`} value={b.type} onChange={(e) => set({ type: e.target.value as FilterType })}>
        {TYPE_ORDER.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
      </select>
      <Assignable v target={`eq:${midi}:${n - 1}`} label={`${EQS[midi.split(':')[0]]}, band ${n}${section < 0 ? '' : `, channel ${section + 1}`}`} off={!gain}><Range v className="fader v" min={-24} max={24} step={0.5} value={g} disabled={!gain}
        aria-label={`Band ${n} gain`} aria-valuetext={`${dbText(g)} dB`} title={gain ? 'Gain. Double-click for 0 dB' : 'This filter type has no gain'}
        style={{ '--a': `${Math.min(50, at(g))}%`, '--b': `${Math.max(50, at(g))}%` } as React.CSSProperties}
        onChange={(e) => set({ gainDb: +e.target.value })} onDoubleClick={() => gain && set({ gainDb: 0 })} /></Assignable>
      <label className="value big"><NumField label={`Band ${n} gain in dB`} value={g} min={-24} max={24} step={0.5} digits={1} disabled={!gain} onChange={(v) => set({ gainDb: v })} />dB</label>
      <label className="value"><NumField label={`Band ${n} frequency in Hz`} value={b.frequency} min={20} max={20000} step={1} digits={0} onChange={(v) => set({ frequency: v })} />Hz</label>
      <label className="value"><NumField label={`Band ${n} Q`} value={b.q} min={0.1} max={18} step={0.1} digits={2} onChange={(v) => set({ q: v })} />Q</label>
      <div className="pair">
        <Btn look="small" on={b.enabled} aria-label={`Band ${n} on`} onClick={() => set({ enabled: !b.enabled })}>{b.enabled ? 'On' : 'Off'}</Btn>
        <Btn look="small" on={b.lfoOn} aria-label={`Band ${n} LFO`} title="Moves the frequency up and down slowly" onClick={() => set({ lfoOn: !b.lfoOn })}>LFO</Btn>
      </div>
      {lfoRow && b.lfoOn && (
        <div className="lfo">
          <label className="value"><NumField label={`Band ${n} LFO rate in Hz`} value={b.lfoRateHz} min={0.01} max={20} step={0.05} digits={2} onChange={(v) => set({ lfoRateHz: v })} />Hz</label>
          <label className="value"><NumField label={`Band ${n} LFO depth in octaves`} value={b.lfoDepth} min={0} max={4} step={0.1} digits={2} onChange={(v) => set({ lfoDepth: v })} />oct</label>
          <select className="field" aria-label={`Band ${n} LFO shape`} value={b.lfoShape} onChange={(e) => set({ lfoShape: e.target.value as LfoShape })}>
            {LFO_SHAPE_ORDER.map((s) => <option key={s} value={s}>{LFO_SHAPE_LABEL[s]}</option>)}
          </select>
        </div>
      )}
    </section>
  )
})

// On a phone there is one band at a time, and its faders go sideways.
function PhoneStrip({ b, n, midi, onChange, onRemove }: { b: Band; n: number; midi: string; onChange: (id: number, patch: Partial<Band>) => void; onRemove: (id: number) => void }) {
  const set = (patch: Partial<Band>) => onChange(b.id, patch), gain = HAS_GAIN[b.type], g = gain ? b.gainDb : 0
  const log = (min: number, max: number) => ({ to: (x: number) => Math.log(x / min) / Math.log(max / min), from: (p: number) => min * Math.pow(max / min, p) }), f = log(20, 20000), q = log(0.1, 18)
  const row = (name: string, unit: string, value: number, digits: number, p: { min: number; max: number; step: number }, at: number, put: (v: number) => void, fader: { min: number; max: number; step: number; from: (p: number) => number }, off = false) => (
    <div className="phone-row"><span>{name}</span>
      <span className="at-fader"><Range className="fader" {...{ min: fader.min, max: fader.max, step: fader.step }} value={at} disabled={off} aria-label={`Band ${n} ${name.toLowerCase()} fader`} aria-valuetext={`${value.toFixed(digits)} ${unit}`} onChange={(e) => put(fader.from(+e.target.value))} /></span>
      <NumField label={`Band ${n} ${name.toLowerCase()}`} value={value} {...p} digits={digits} disabled={off} onChange={put} /><span className="dim">{unit}</span></div>)
  const round = (v: number, by: number) => Math.round(v / by) * by
  return (
    <section className={`strip ${b.enabled ? '' : 'off'}`} aria-label={`Band ${n}`}>
      <div className="head"><strong>{n}</strong>
        <select className="field grow" aria-label={`Band ${n} type`} value={b.type} onChange={(e) => set({ type: e.target.value as FilterType })}>{TYPE_ORDER.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}</select>
        <Btn on={b.enabled} aria-label={`Band ${n} on`} onClick={() => set({ enabled: !b.enabled })}>{b.enabled ? 'On' : 'Off'}</Btn>
        <Btn on={b.lfoOn} aria-label={`Band ${n} LFO`} title="Moves the frequency up and down slowly" onClick={() => set({ lfoOn: !b.lfoOn })}>LFO</Btn>
        <Btn look="icon" aria-label={`Delete band ${n}`} title="Undo brings it back" onClick={() => onRemove(b.id)}><Icon name="close" /></Btn></div>
      {row('Gain', 'dB', g, 1, { min: -24, max: 24, step: 0.5 }, g, (v) => set({ gainDb: v }), { min: -24, max: 24, step: 0.1, from: (v) => round(Math.abs(v) < 0.4 ? 0 : v, 0.1) }, !gain)}
      {row('Frequency', 'Hz', b.frequency, 0, { min: 20, max: 20000, step: 1 }, f.to(b.frequency), (v) => set({ frequency: v }), { min: 0, max: 1, step: 0.001, from: (p) => Math.round(f.from(p)) })}
      {row('Width', 'Q', b.q, 2, { min: 0.1, max: 18, step: 0.1 }, q.to(b.q), (v) => set({ q: v }), { min: 0, max: 1, step: 0.001, from: (p) => round(q.from(p), 0.01) })}
      {b.lfoOn && <>
        {row('LFO rate', 'Hz', b.lfoRateHz, 2, { min: 0.01, max: 20, step: 0.05 }, b.lfoRateHz, (v) => set({ lfoRateHz: v }), { min: 0.01, max: 20, step: 0.01, from: (v) => v })}
        {row('LFO depth', 'oct', b.lfoDepth, 2, { min: 0, max: 4, step: 0.1 }, b.lfoDepth, (v) => set({ lfoDepth: v }), { min: 0, max: 4, step: 0.01, from: (v) => v })}
        <select className="field" aria-label={`Band ${n} LFO shape`} value={b.lfoShape} onChange={(e) => set({ lfoShape: e.target.value as LfoShape })}>{LFO_SHAPE_ORDER.map((s) => <option key={s} value={s}>{LFO_SHAPE_LABEL[s]}</option>)}</select></>}
      <MidiSpot target={`eq:${midi}:${n - 1}`} label={`${EQS[midi.split(':')[0]]}, band ${n}`} off={!gain} />
    </section>
  )
}

export default function Editor({ e, empty }: { e: Engine; empty?: React.ReactNode }) {
  const name = (a: number) => (a < 0 ? 'All channels' : e.side === 'in' ? `Channel ${a + 1}`
    : e.numChannels === 2 ? (a ? 'Right' : 'Left') : !e.outs[a] ? `Out ${a + 1}`
    : `Out ${e.outs[a].channel}` + (e.outs[a].plays.length ? ` · ${e.outs[a].plays.length === 1 ? NAMES[e.outs[a].plays[0]] : e.outs[a].plays.join(' ')}` : ''))
  // Without those that nothing plays on.
  const sections = [-1, ...Array.from({ length: e.numCh }, (_, i) => i).filter((i) => e.side === 'in' || i < 2 || !e.outs[i] || e.outs[i].plays.length || e.rack.channels[i]?.length || i === e.active)]
  const curves = useMemo<readonly Curve[]>(() => (e.side === 'in' ? ['processed'] : (['mono', 'L', 'R'] as const).filter((k) => e.showOut[k])), [e.side, e.showOut])
  const trim = e.side === 'out' ? e.rack.trimDb ?? 0 : 0
  // The other of the two output stages. Its channels can differ, then there are two curves.
  const otherRack = e.at === 'room' ? e.rackOut : e.rackRoom, otherOn = e.side === 'out' && !e.phones && !e.bypassed[e.at === 'room' ? 'out' : 'room']
  const other = useMemo(() => {
    if (!otherOn) return undefined
    const lists = e.active >= 0 ? [[...otherRack.global, ...(otherRack.channels[e.active] ?? [])]] : listsOf(otherRack)
    return lists.filter((l) => l.some((b) => b.enabled))
  }, [otherRack, otherOn, e.active])
  const lfoRow = e.bands.some((b) => b.lfoOn)
  const phone = usePhone(), shown = Math.max(0, e.bands.findIndex((b) => b.id === e.selectedId))
  const nothing = !e.rack.global.length && !e.rack.channels.some((c) => c.length)
  return (<>
    <div className="tools edit-row">
      <div className="group" role="group" aria-label="Channels to edit">
        {sections.map((a) => {
          const count = (a < 0 ? e.rack.global : e.rack.channels[a] ?? []).length
          return <Btn key={a} look="view" on={a === e.active} onClick={() => e.switchSection(a)}>{name(a)}{count ? <span className="dim" aria-label={`${count} bands`}>{count}</span> : null}</Btn>
        })}
      </div>
      <span className="grow" />
      {e.side === 'out' && e.viz !== 'off' && (
        <div className="group" role="group" aria-label="Signal after the EQ">
          {(['mono', 'L', 'R'] as const).map((k) => (
            <Btn key={k} look="view" on={e.showOut[k]} title={`Show ${k === 'mono' ? 'both channels mixed' : k === 'L' ? 'the left channel' : 'the right channel'} after the EQ`}
              onClick={() => e.setShowOut((s) => ({ ...s, [k]: !s[k] }))}>
              <span className="legend"><i style={{ background: CURVES[k] }} />{k === 'mono' ? 'Mix' : k}</span>
            </Btn>
          ))}
        </div>
      )}
      {phone ? <Btn look="view" on={e.viz !== 'off'} onClick={() => e.setViz(e.viz === 'off' ? 'wave' : 'off')} title="Show the live signal as a curve">Live</Btn> : <><span className="dim" aria-hidden="true">Live signal</span>
      <Choice look="view" label="Live signal" value={e.viz} onPick={e.setViz} options={[['off', 'Hidden', 'No live signal. Saves some CPU'], ['wave', 'Curve', 'Show the live signal as a curve'], ['bars', 'Bars', 'Show the live signal as octave bars']]} /></>}
    </div>
    <EqPlot bands={e.bands} fs={e.audio.sampleRate || 48000} side={e.side} bypass={e.bypass && !nothing} signal={e.viz} curves={curves}
      reference={e.active < 0 ? undefined : e.rack.global} other={other} selectedId={e.selectedId}
      onSelect={e.setSelectedId} onChange={e.patchBand} onAdd={e.addBand} onRemove={e.removeBand} />
    <div className="tools" style={{ margin: '6px 2px 8px', minHeight: 28 }}>
      <span className="hint">
        {e.active < 0 ? (TOUCH ? 'Drag a point to shape the sound. Tap the plot twice for a new band.' : 'Drag a point to shape the sound. Scroll on it for the width, double-click the plot for a new band.')
          : `You are editing ${name(e.active).toLowerCase()} only.${e.rack.global.length ? ' The dashed curve for all channels applies as well.' : ''}`}
        {!!other?.length && ` Dotted: the ${e.at === 'room' ? 'loudspeaker' : 'room'} correction, which applies too.`}
      </span>
      {e.loaded && nothing && empty}
      {trim < 0 && <Btn look="small" onClick={e.removeTrim} title="This correction boosts some frequencies, so everything is turned down by this amount to avoid distortion. Click to remove.">
        Turned down {Math.abs(trim).toFixed(1)} dB to avoid distortion<Icon name="close" /></Btn>}
    </div>
    <h2 className="sr">{name(e.active)}: bands</h2>
    {phone && e.loaded ? <>
      <div className="bands" role="group" aria-label="Bands">{e.bands.map((b, i) => <Btn key={b.id} look="view" on={i === shown} aria-label={`Band ${i + 1}`} onClick={() => e.setSelectedId(b.id)}>{i + 1}</Btn>)}<Btn aria-label="Add band" onClick={() => e.addBand()}>+</Btn></div>
      {e.bands[shown] && <PhoneStrip b={e.bands[shown]} n={shown + 1} midi={`${e.at}:${e.active}`} onChange={e.patchBand} onRemove={e.removeBand} />}
    </> : <div className="strips">
      {e.loaded && e.bands.map((b, i) => <Strip key={b.id} b={b} n={i + 1} midi={`${e.at}:${e.active}`} sel={b.id === e.selectedId} lfoRow={lfoRow}
        onSelect={e.setSelectedId} onChange={e.patchBand} onRemove={e.removeBand} />)}
      {e.loaded && <Btn look="add" onClick={() => e.addBand()}>Add band</Btn>}
    </div>}
  </>)
}
