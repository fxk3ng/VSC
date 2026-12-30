import type React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { FREQS, targetDb } from './measure'
import { Measured as Used, middle, plus, Stages } from './useStages'
import { baseOf, centreOf, Curve, Item, positions, Shots, TAIL, Tune, when } from './library'
import { SECONDS, Sweeps, useSweeps } from './sweeps'
import { ArrivalPlot, COLORS, LevelPlot, Line } from './MeasurePlots'
import { hzText } from './EqPlot'
import { NAMES } from './speakerSetup'
import { Btn, Choice, ConfirmBtn, NumField, Range } from './ui'
import type { Engine } from './useEngine'

// The view EQ, corrections from a measurement: which one, the target curve,
// comparing by ear, and what it is calculated with.

// Stored measurements to choose from, those of the output in use first.
export function Measurements({ e, items: some = e.lib.items, current, changed, onUse, what }: { e: Engine; items?: Item[]; current: Item | null; changed?: boolean; onUse: (name: string) => void; what: string }) {
  const file = useRef<HTMLInputElement>(null), here = e.output && e.pair > 1 ? `${e.output}#${e.pair}` : e.output
  const items = [...some].sort((a, b) => +(b.info.output === here) - +(a.info.output === here))
  return (<>
    <ul className="list measured" aria-label={`Measurements for the ${what}`}>
      {!items.length && <li className="item dim">{e.lib.ready ? 'Nothing measured yet' : 'Loading…'}</li>}
      {items.map((i) => <li key={i.name}>
        <button type="button" className="item" aria-current={i.name === current?.name || undefined} disabled={!i.info.places.length} title={i.info.places.length ? `Use ${i.name} for the ${what}` : 'No position is complete yet'} onClick={() => onUse(i.name)}>{i.name}</button>
        {i.name === current?.name && <span className="tag use">{changed ? 'In use, changed' : 'In use'}</span>}
        <span className="dim about">{i.info.output !== here && i.info.loudspeaker && i.info.loudspeaker !== i.name ? `${i.info.loudspeaker}, ` : ''}{positions(i.info.places.length)}<span className="date">, {when(i.info.date)}</span></span>
      </li>)}
    </ul>
    <div className="line">
      <Btn onClick={() => e.setView('measure')}>{items.length ? 'Measure again or manage' : 'Measure your loudspeakers'}</Btn>
      <Btn onClick={() => file.current?.click()} title="A .vscm file, for example from another computer">Import a file</Btn>
      <input ref={file} type="file" hidden accept=".vscm" aria-label="Measurement file" onChange={(x) => { const f = x.target.files?.[0]; x.target.value = ''; if (f) e.lib.importFile(f).then((n) => { if (n) onUse(n) }) }} />
      {current && current.info.output !== here && <span className="warn">This was measured with another output.</span>}
    </div>
  </>)
}

export default function Measured({ e, st, part }: { e: Engine; st: Stages; part: 'device' | 'room' }) {
  const sw = useSweeps(e), [checked, setChecked] = useState<{ shots: Shots; key: string } | null>(null)
  useEffect(() => { e.lib.refresh().catch(() => {}) }, [])                                                       // another window may have measured
  const keys = useRef((_: string) => {})
  keys.current = (n) => {
    if (sw.now) return
    if (n === 'r') st.pickRoom(st.roomShows !== 'on')
    else { const v = n === '0' ? 'off' : st.versions[+n - 1]?.id; if (v) st.pick(v) }
  }
  useEffect(() => {
    const h = (x: KeyboardEvent) => {
      const t = x.target as HTMLElement
      if (/^[\dr]$/i.test(x.key) && !x.metaKey && !x.ctrlKey && !x.altKey && !t.matches?.('input:not([type=range], [type=checkbox]), select')) keys.current(x.key.toLowerCase())
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])
  const error = sw.error || e.lib.error, m = part === 'room' ? st.b : st.a
  return (<>
    {error && <div className="note" role="alert">{error} <Btn look="small" onClick={() => { sw.setError(''); e.lib.setError('') }}>OK</Btn></div>}
    <section className="panel settings measure">
      <div>
        <h2>Measurement</h2>
        <div>
          <p className="dim">{part === 'room' ? 'Take one from where you sit: it tells what the room does to the bass.' : 'Of your own loudspeakers. One taken close to them, about 1 m, tells most about the loudspeaker.'}</p>
          <Measurements e={e} current={m.item} changed={part === 'room' ? st.byHand.room : st.byHand.out} what={part === 'room' ? 'room' : 'loudspeaker'} onUse={(n) => st.use(part === 'room' ? { room: n } : { out: n })} />
          {!m.item && <Gone e={e} label={part === 'room' ? e.room.label : e.activePreset} />}
          {st.loading && <p role="status">Loading the measurement…</p>}
          {m.item && !st.loading && m.many && !m.all && e.setup.state && <p className="warn">None of the loudspeakers of this measurement are in use now. Set them up in Loudspeakers.</p>}
          {m.item && !m.many && e.bus.length > 0 && <p className="hint">Only left and right were measured, and all loudspeakers get their correction. Measure again to give each its own.</p>}
        </div>
      </div>
      {part === 'device' && st.a.all && st.shown && <Speaker e={e} st={st} sw={sw} checked={checked} setChecked={setChecked} />}
      {part === 'room' && st.b.all && <Room st={st} busy={!!sw.now} />}
    </section>
  </>)
}

// Folded away, but it says what is set.
const More = ({ title, now, children }: { title: string; now: string; children: React.ReactNode }) => (
  <div><h2>{title}</h2><details className="more"><summary aria-label={`${title}: ${now}`}><span>{now}</span><b>Change</b></summary>{children}</details></div>
)
const EQUAL = 'All are played equally loud, because louder always seems better.'

function Speaker({ e, st, sw, checked, setChecked }: { e: Engine; st: Stages; sw: Sweeps; checked: { shots: Shots; key: string } | null; setChecked: (c: { shots: Shots; key: string }) => void }) {
  const { shown, split, a, mine, full } = st, all = a.all!, t = a.tune, plan = shown.plan
  // Of many loudspeakers: the plot shows the average, or one of them.
  const [picked, setPicked] = useState<string>('all'), one = a.many ? all.roles.indexOf(picked as never) : -1, seenBy = all.sides[one] ?? all.both, eq = plan.eqs[one] ?? plan.eq
  const live = (patch: Partial<Tune>) => st.tune('out', patch)
  const check = () => sw.session(async () => {
    const got = await sw.sweep(st.signals?.map((_, i) => i) ?? (e.numChannels >= 2 ? [0, 1] : [0]), sw.s.level ?? -30, 'Checking with the correction', SECONDS, st.signals ?? true)
    setChecked({ shots: Object.fromEntries(got.map((x, ch) => [`${st.centre}:${ch}`, x])), key: st.inUse })
  })
  const seen = checked?.key === st.inUse ? checked : null
  const result = useMemo(() => seen && st.compare(seen.shots), [seen, st.inUse])

  // The measurement stays where it is, whatever the target. Room filters from
  // another measurement say nothing about this one.
  const zero = middle(seenBy.db), same = st.b.item?.name === a.item?.name, room = same && st.roomShows === 'on' && (one < 0 ? st.roomEq : st.roomOf(one))
  const lines: Line[] = [{ name: 'Measured', color: COLORS.measured, db: seenBy.db.map((d) => d - zero) },
    { name: `With ${shown.name}${room ? ' and room' : ''}, calculated`, color: COLORS.after, db: plus(seenBy.db, eq, room || FREQS.map(() => 0)).map((d) => d - zero) }]
  if (result && one < 0 && (same || !st.b.item)) lines.push({ name: 'Checked at position 1', color: COLORS.check, db: result.db.map((d) => d - result.shift - zero) })
  lines.push({ name: 'Target', color: '#eceded', dashed: true, db: FREQS.map((f) => targetDb(f, shown.target) + plan.offset - zero) })
  const louder = a.many ? Math.max(...all.levels) - Math.min(...all.levels) : all.levels.length > 1 ? all.levels[1] - all.levels[0] : 0

  return (<>
    <div>
      <h2>Target curve</h2>
      <div>
        <div className="line">
          <div className="group curves" role="group" aria-label="Compare by ear">
            {([['off', 'Without'], ...st.curves.map((c) => [c.id, c.name])] as [string, string][]).map(([id, name], i) => (
              <Btn key={id} on={st.heard === id} className={id === shown.id ? 'shown' : ''} disabled={!!sw.now} title={`${id === 'off' ? 'Play the loudspeaker without its correction' : `Play with ${name}`} (key ${i})`} onClick={() => st.pick(id)}>{name}</Btn>))}
            <Btn look="plain" disabled={full} aria-label="Add a curve" title={`Copy ${shown.name} to a curve of your own`} onClick={() => st.add()}>+ Add</Btn>
          </div>
        </div>
        <p className="hint">{st.byHand.out ? 'You changed the filters by hand since. Choose a curve to calculate them again.' : st.stale.out ? 'You changed the setup of the loudspeakers since. Choose a curve to calculate it again.' : `Play some music and click through them, or press 0 to ${st.curves.length}. ${EQUAL}`}</p>
        <div className="line">
          {mine ? <input className="field" aria-label="Name of the curve" maxLength={24} value={shown.name} onChange={(x) => st.edit({ name: x.target.value } as Partial<Curve>)} style={{ width: 160 }} /> : <b style={{ minWidth: 60 }}>{shown.name}</b>}
          <label className="num"><NumField label="Slope in dB per octave" value={shown.target.slope} min={-3} max={1} step={0.1} digits={1} disabled={!mine && full} onChange={(slope) => st.aim({ slope })} />dB per octave</label>
          <label className="num"><NumField label="Bass in dB" value={shown.target.bass} min={-6} max={9} step={0.5} digits={1} disabled={!mine && full} onChange={(bass) => st.aim({ bass })} />dB bass</label>
          {mine ? <ConfirmBtn look="small" label={`Delete ${shown.name}`} onConfirm={st.removeCurve}>Delete</ConfirmBtn> : <span className="dim">Changing a number makes a copy, so you can compare the two.</span>}
        </div>
        {a.many && all.sides.length > 1 && <div className="line"><Choice label="Shown" look="view" value={one < 0 ? 'all' : picked} onPick={setPicked} options={[['all', 'All', 'The average of all loudspeakers'], ...all.roles.map((r) => [r, NAMES[r], `Show ${NAMES[r].toLowerCase()} with its own correction`] as [string, string, string])]} /></div>}
        <LevelPlot lines={lines} spread={a.used.length > 1 ? seenBy.spread : undefined} range={plan.range} />
        <p>{split > 20 ? `Above ${hzText(split)}, where the loudspeaker decides, its broad errors` : 'The errors'} go from <b>{plan.before.toFixed(1)} dB</b> to <b>{plan.after.toFixed(1)} dB</b> on average {plan.channels ? 'with filters for each loudspeaker' : `with ${plan.filters.length} filter${plan.filters.length === 1 ? '' : 's'}`} (calculated).
          {result && ` Checked at position 1${same || !st.b.item ? '' : ` of ${st.b.item!.name}`}: the filters do what was calculated, to within ${result.off.toFixed(1)} dB.${result.off > 1 ? ' If the microphone is not exactly where it was, that is part of it.' : ''}`}</p>
        {plan.limited && <p className="warn">Somewhere between {hzText(plan.limited[0])} and {hzText(plan.limited[1])} this target needs more boost than the {t.maxBoost} dB you allow, so the sound stays below it.</p>}
        {a.many && louder > 1.5 && <p className="warn">The levels of the loudspeakers differ by {louder.toFixed(1)} dB. Set them in Loudspeakers.</p>}
        {!a.many && Math.abs(louder) > 1.5 && <p className="warn">The {louder > 0 ? 'right' : 'left'} loudspeaker arrives {Math.abs(louder).toFixed(1)} dB louder. Check the distances, or balance them in Routing.</p>}
        {a.used.length < 3 && <p className="hint">Three or more positions make the correction less dependent on where exactly you sit.</p>}
        {sw.now ? <><p role="status">{sw.now.text}</p><progress max={1} value={sw.now.progress} aria-label="Progress" /><Btn look="mute" on onClick={() => { sw.stop.current = true }}>Stop</Btn></>
          : <div className="line">
            <Btn disabled={!sw.mic || !st.canCheck} onClick={check} title="Plays a sweep through both stages. Play a curve first, and put the microphone back at position 1">Check at position 1</Btn>
            <span className="dim">{sw.mic ? 'Measures again with both stages in use.' : 'Choose a microphone in Measure to check the result.'}</span>
          </div>}
        <details className="help"><summary>Numbers</summary>
          <table><thead><tr><th>Frequency</th>{lines.map((l) => <th key={l.name}>{l.name}</th>)}</tr></thead>
            <tbody>{FREQS.flatMap((f, i) => (i % 24 ? [] : [<tr key={i}><td>{hzText(f)}</td>{lines.map((l) => <td key={l.name}>{l.db[i].toFixed(1)} dB</td>)}</tr>]))}</tbody></table>
        </details>
      </div>
    </div>
    <More title="Limits" now={`${hzText(t.from)} to ${hzText(t.to)}, ${t.maxBoost} dB boost and ${t.bands} filters at most`}>
      <div className="line">
        <label className="num">Correct from<NumField label="Correct from, in Hz" value={t.from} min={20} max={1000} step={10} digits={0} onChange={(v) => live({ from: v })} /></label>
        <label className="num">to<NumField label="Correct up to, in Hz" value={t.to} min={1000} max={20000} step={100} digits={0} onChange={(v) => live({ to: v })} />Hz</label>
        <label className="num"><NumField label="Largest boost in dB" value={t.maxBoost} min={0} max={12} step={1} digits={0} onChange={(v) => live({ maxBoost: v })} />dB boost at most</label>
        <label className="num"><NumField label="Largest number of filters" value={t.bands} min={1} max={16} step={1} digits={0} onChange={(v) => live({ bands: Math.round(v) })} />filters at most</label>
      </div>
      <p className="hint">These apply to all curves. Only broad errors are corrected here, because narrow ones are mostly reflections. Where the positions differ (shaded), less is done. The dark ends are beyond your limits or beyond what the loudspeaker plays.</p>
    </More>
    <Places st={st} m={a} />
    <More title="Reflections" now={`What arrives more than ${t.gateMs.toFixed(1)} ms late is left out`}>
        <div className="line">
          <label className="row">Leave out what arrives later than
            <span className="at-fader"><Range className="fader" aria-label="Window in ms" aria-valuetext={`${t.gateMs} ms`} min={2} max={40} step={0.5} value={t.gateMs} onChange={(x) => live({ gateMs: +x.target.value })} /></span><b>{t.gateMs.toFixed(1)} ms</b></label>
          <label className="row">Always keep at least
            <select className="field" aria-label="Periods to keep" value={a.cycles} onChange={(x) => live({ cycles: +x.target.value })}>{[3, 6, 10, 15].map((c) => <option key={c} value={c} disabled={c < 6 && split <= 20}>{c} periods</option>)}</select></label>
        </div>
        {a.shots && <ArrivalPlot shot={a.shots[Object.keys(a.shots).sort().find((k) => k.startsWith(`${a.used[0]}:`))!]} window={a.now} />}
        <p className="hint">Peaks after the start are reflections from the desk and the walls. An equalizer cannot remove them, so they should not shape the correction. {split > 20 ? `Below ${hzText(split)} everything counts, because the room needs time to build up.` : `A longer window is needed in the bass; at 50 Hz it is ${Math.round(Math.max(t.gateMs, a.cycles * 20))} ms.`}</p>
    </More>
  </>)
}

function Room({ st, busy }: { st: Stages; busy: boolean }) {
  const { b, split, rooms, roomViews } = st, t = b.tune, sides = b.all?.sides.length ?? 0
  const live = (patch: Partial<Tune>) => st.tune('room', patch)
  return (<>
    <div>
      <h2>Compare</h2>
      <div>
        <div className="line">
          <div className="group" role="group" aria-label="Room correction">
            {([['off', 'Without'], ['on', 'With room correction']] as const).map(([id, name]) => <Btn key={id} on={st.roomShows === id} disabled={busy} title={`${id === 'on' ? 'Even out what the room does in the bass' : 'Leave the room as it is'} (key R changes it)`} onClick={() => st.pickRoom(id === 'on')}>{name}</Btn>)}
          </div>
        </div>
        <p className="hint">{st.byHand.room ? 'You changed the filters by hand since. Choose “With room correction” to calculate them again.' : st.stale.room ? 'You changed the setup of the loudspeakers since. Choose “With room correction” to calculate it again.' : `Play some music and click, or press R. ${EQUAL}`}</p>
      </div>
    </div>
    <div>
      <h2>Bass</h2>
      <div>
        <div className="line">
          <label className="num">Below<NumField label="The room decides below, in Hz" value={split} min={20} max={800} step={10} digits={0} onChange={(v) => live({ split: v })} />Hz</label>
          <label className="num"><NumField label="Largest boost for the room in dB" value={t.roomBoost} min={0} max={9} step={1} digits={0} disabled={!rooms.length} onChange={(v) => live({ roomBoost: v })} />dB boost at most</label>
          <label className="num"><NumField label="Largest number of filters for the room" value={t.roomBands} min={1} max={16} step={1} digits={0} disabled={!rooms.length} onChange={(v) => live({ roomBands: Math.round(v) })} />filters at most</label>
          {!b.many && sides > 1 && rooms.length > 0 && <Choice label="Left and right" value={t.apart ? 'apart' : 'same'} onPick={(v) => live({ apart: v === 'apart' })} options={[['apart', 'Left and right separately', 'Each loudspeaker excites the room from its own place'], ['same', 'Both the same', 'One set of filters for the average of both']]} />}
        </div>
        {roomViews.length > 0 ? <div className="two">{roomViews.map((v) => <div key={v.name}>
          <LevelPlot upTo={Math.min(1000, Math.max(200, 2 * split))} name={`Bass ${v.name ? `of the ${v.name.toLowerCase()} ${v.name === NAMES.Sub ? '' : 'loudspeaker '}` : ''}in the room against frequency`} note={`${v.name || 'Both'}, dB`} spread={b.used.length > 1 ? v.spread : undefined} range={v.d.range}
            lines={[{ name: 'Measured', color: COLORS.measured, db: v.bass }, { name: 'With room correction', color: COLORS.after, db: v.after }]} />
          <p>{v.d.range[0] === v.d.range[1] ? 'The loudspeaker does not play this low, so there is nothing to correct.' : v.high > 1 ? <>Strongest resonance: <b>{v.high.toFixed(1)} dB</b> at {hzText(v.at)}. With {v.d.filters.length} filter{v.d.filters.length === 1 ? '' : 's'} at most <b>{Math.max(0, v.left).toFixed(1)} dB</b> stands out (calculated).</> : 'No resonance stands out here.'}</p>
        </div>)}</div> : <p className="dim">Nothing is left to the room. The loudspeaker correction does everything.</p>}
        <p className="hint">Below this frequency the room decides what you hear, and loudspeaker and room cannot be told apart; 200 to 400 Hz is usual. Resonances are cut. Narrow dips are cancellations: they stay, because a boost only costs power. The room correction is the same for every curve and stays when you load another correction or preset.</p>
        {b.item && st.a.item && b.item.name !== st.a.item.name && <p className="hint">The loudspeaker uses another measurement: {st.a.item.name}. That is fine: one close to it for the loudspeaker, one at your seat for the room.</p>}
      </div>
    </div>
    <Places st={st} m={b} />
  </>)
}

const Gone = ({ e, label }: { e: Engine; label: string }) => (e.lib.ready && TAIL.test(baseOf(label)) ? <p className="hint">The measurement for “{baseOf(label).replace(TAIL, '')}” was deleted or renamed. Its filters stay in use.</p> : null)

function Places({ st, m }: { st: Stages; m: Used }) {
  if (!m.item || m.item.info.places.length < 2) return null
  const { places, without } = m.item.info, first = centreOf(places)
  const list = [first, ...places.filter((p) => p !== first)]
  return (<More title="Positions" now={without.length ? `${m.used.length} of ${places.length} are used` : `All ${places.length} are used`}><div className="line" role="group" aria-label="Positions used">
    {list.map((p, i) => {
      const on = !without.includes(p), [x, y] = p.split(','), name = i ? `${x} / ${y} cm` : 'Position 1'
      return <Btn key={p} look="view" on={on} aria-label={`Use ${name}`} title={`${i ? 'Right / towards the loudspeakers, from the centre' : 'Where your head usually is'}. Click to ${on ? 'leave it out' : 'use it'}`} disabled={on && m.used.length === 1} onClick={() => st.leaveOut(m, p)}>{name}</Btn>
    })}
    <span className="dim">Click one to leave it out or to use it again.</span></div></More>)
}
