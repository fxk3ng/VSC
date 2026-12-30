import { useEffect, useRef, useState } from 'react'
import { type Meters, posToDb } from './RoutingView'
import { useBars } from './meters'
import { usePoll } from './usePoll'
import SystemSetup from './SystemSetup'
import { Btn, Check, Choice, Icon, NumField, Range, Switch, Tabs } from './ui'
import { Assignable } from './midi'
import { Bus, layoutName, LAYOUTS, NAMES, OFF_DB, Role, rolesOf, Sub, Wires, wiresOf } from './speakerSetup'
import { useLimited } from './SourceBar'
import type { Engine } from './useEngine'
import { isLinux, UNDO_KEY } from './system'

// The loudspeakers around the seat, seen from above. A click opens one; what it
// plays, where and how loud is set beside the drawing.
const ANGLE: Record<Role, number> = { L: -30, R: 30, C: 0, Sub: -62, Ls: -110, Rs: 110, Lb: -145, Rb: 145, Tl: -48, Tr: 48, Tml: -90, Tmr: 90, Tbl: -132, Tbr: 132, Lw: -62, Rw: 62 }
const spot = (r: Role, seven: boolean, wide: boolean) => {
  const a = (wide && r === 'Sub' ? 180 : seven && (r === 'Ls' || r === 'Rs') ? Math.sign(ANGLE[r]) * 95 : ANGLE[r]) * Math.PI / 180, far = r[0] === 'T' ? 21 : 41
  return { x: 50 + far * Math.sin(a), y: 50 - far * Math.cos(a) }
}

// Moved directly, without React, like the meters in Routing.
function Levels({ bus, box }: { bus: Bus; box: React.RefObject<HTMLDivElement> }) {
  const show = useBars(box, (el, _, frac) => { el.style.transform = `scaleX(${frac.toFixed(4)})` })
  usePoll<Meters>('/api/meters', 40, true, (m) => bus.forEach((r, i) => { if (r) show(r, m.signals?.[i] ?? 0) }))
  return null
}

const Slide = (p: { midi: [string, string]; place?: (at: number) => number; name: string; title: string; value: number; min: number; max: number; step: number; unit: string; text?: string; disabled?: boolean; onSet: (v: number) => void }) => (
  <label className="row slide" title={p.title}><span>{p.name}</span>
    <Assignable target={p.midi[0]} label={p.midi[1]} off={p.disabled} place={p.place}><Range className="fader" min={p.min} max={p.max} step={p.step} value={p.value} disabled={p.disabled} aria-valuetext={p.text ?? `${+p.value.toFixed(1)} ${p.unit}`} onChange={(x) => p.onSet(+x.target.value)} /></Assignable>
    <b>{p.text ?? `${+p.value.toFixed(1)} ${p.unit}`}</b></label>
)
const NOISE_MS = 1200                                   // as in SpeakerNoise.h
const CUTS = [40, 50, 60, 70, 80, 90, 100, 110, 120, 150, 200]

export default function SpeakersView({ e }: { e: Engine }) {
  const { state: u, change, error, noise } = e.setup, box = useRef<HTMLDivElement>(null), [sel, setSel] = useState<Role>('C')
  const roles = u ? rolesOf(u.layout, u.sub) : [], open = roles.includes(sel) ? sel : 'L'
  const full = useLimited(e)
  const [check, setCheck] = useState(false), [asked, setAsked] = useState<Role | null>(null), [lit, setLit] = useState<Role | null>(null)
  useEffect(() => { if (u && !roles.includes(sel)) setSel('L') }, [u?.layout, u?.sub])
  useEffect(() => { if (!lit) return; const t = setTimeout(() => setLit(null), NOISE_MS); return () => clearTimeout(t) }, [lit])
  if (!u) return <p className="empty">Loading…</p>

  // many: more than two loudspeakers. plain: two, and nothing to set up between them.
  const many = e.listening.now === 'multichannel', plain = !many && !u.sub, upmix = many && u.upmix, { said, state: src } = e.source, makes = (r: Role) => upmix && (!said || !!src!.made.includes(r))
  const s = u.speakers.find((x) => x.role === open)!, device = e.devices.find((d) => d.uid === e.output), quiet = lit ?? u.solo
  const wires = (r: Role) => u.speakers.find((x) => x.role === r)!.wires, bass = u.sub && wires('Sub').length > 0, several = u.subs.length > 1
  const set = (c: object) => change({ speakers: [{ role: open, ...c }] })
  const nameOf = (c: number) => { const n = device?.channelNames?.[c - 1]; return n && !/^\d+$/.test(n) ? n : '' }, label = (c: number) => `${c}${nameOf(c) && `: ${nameOf(c)}`}`
  const channels = Array.from({ length: u.outputs }, (_, i) => i + 1), free = channels.filter((c) => !roles.some((r) => wires(r).includes(c)))
  // One loudspeaker on each channel: the two swap. Else this one just goes there.
  const connect = (c: number) => {
    const other = roles.find((r) => r !== open && wires(r).length === 1 && wires(r)[0] === c), to: Wires = { [open]: c ? [c] : [] }
    if (c && other && !u.shared && s.wires.length === 1) to[other] = s.wires
    change({ wires: wiresOf(u, to) })
  }
  // The channel check: a click on a loudspeaker opens it as always, and it makes a noise.
  const pick = async (r: Role) => {
    setSel(r)
    if (!check) return
    setAsked(r); setLit(null)
    if (wires(r).length && await noise(r)) setLit(r)
  }
  const heard = !check ? 'Hear which loudspeaker is on which channel.' : e.monitor.mute ? 'Mute is on, so nothing plays.' : !asked || !roles.includes(asked) ? 'Click a loudspeaker to hear it.'
    : !wires(asked).length ? `${NAMES[asked]} is not connected.` : plain && e.monitor.mono ? 'Mono is on, so both play.' : `${NAMES[asked]}: channel ${wires(asked).map((c) => `${c}${nameOf(c) && ` (${nameOf(c)})`}`).join(' and ')}`
  const setSubs = (to: number[]) => change({ wires: wiresOf(u, { Sub: [...to].sort((a, b) => a - b) }) })
  const setSub = (channel: number, c: Partial<Sub>) => change({ subs: [{ channel, ...c }] })
  return (<>
    <div className="tools">
      <h2>Loudspeakers</h2>
      {many ? <Choice label="Layout" value={u.layout} options={LAYOUTS.map((l) => [l, layoutName(l, u.sub), rolesOf(l, u.sub).map((r) => NAMES[r]).join(', ')] as const)} onPick={(layout) => change({ layout })} />
        : <Choice label="Layout" value={u.sub ? 'sub' : 'two'} options={[['two', '2.0', 'Left and right'], ['sub', '2.1', 'Left, right and one or more subwoofers']]} onPick={(v) => change({ sub: v === 'sub' })} />}
      {many && <Btn on={u.sub} onClick={() => change({ sub: !u.sub })}>Subwoofer</Btn>}
      <span className="grow" />
      <Btn onClick={e.setup.undo} disabled={!e.setup.canUndo} title={`Undo the last change (${UNDO_KEY})`}>Undo</Btn>
    </div>
    {error && <div className="note" role="alert">{error} <Btn look="small" onClick={e.setup.clearError}>OK</Btn></div>}
    {!plain && <div className="tools head"><Tabs label="Set up" value={e.setupFrom.tab} onPick={(tab) => e.setSetupFrom((s) => ({ ...s, tab }))} options={[['edit', 'By hand', 'Set everything yourself'], ['measured', 'From a measurement', 'Levels, distances and bass from a measurement of all loudspeakers']]} /></div>}
    {!plain && e.setupFrom.tab === 'measured' ? <SystemSetup e={e} u={u} /> : <section className="panel settings measure upmix" aria-label="Loudspeakers"><div className="beside">
      <div className="draw">
        <div className="line check"><Btn on={check} onClick={() => { setCheck(!check); setAsked(null) }} title="A short noise from the loudspeaker you click">Channel check</Btn><span className="hint" role="status">{heard}</span></div>
        <div className="around" ref={box} role="group" aria-label="The loudspeakers from above">
          <svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="41" />{roles.some((r) => r[0] === 'T') && <circle cx="50" cy="50" r="21" strokeDasharray="1.4 1.4" />}
            <g className="seat"><circle cx="50" cy="50" r="3" /><path d="M48.6 47.2l1.4 -1.8l1.4 1.8" /></g></svg>
          {roles.map((r) => {
            const { x, y } = spot(r, u.layout[0] >= '7', u.layout[0] === '9'), c = wires(r), on = c.length > 2 ? `${c.length} ch` : c.join('+') || '–'
            return <button type="button" key={r} className={`speaker ${quiet && quiet !== r ? 'quiet' : ''} ${quiet === r ? 'alone' : ''} ${r[0] === 'T' ? 'top' : ''}`} aria-pressed={r === open} aria-label={NAMES[r]} title={`${NAMES[r]}, ${c.length ? `channel ${c.join(', ')}` : 'not connected'}`}
              style={{ left: `${x}%`, top: `${y}%` }} onClick={() => pick(r)}><strong>{r}</strong><span className="dim">{on}</span><i><i data-m={r} /></i></button>
          })}
        </div>
        <Levels bus={u.bus} box={box} />
        {many && u.shared && <p className="hint" role="status">{layoutName(u.layout, u.sub)} has {roles.length} signals. {device?.name ?? 'This output'} has {u.outputs} channel{u.outputs === 1 ? '' : 's'}, {u.outputs < 2 ? 'it needs two.' : <>so they share {u.outputs === 2 ? 'them' : 'two'}{upmix && ': that sounds like the original. Surround above 100 % adds room sound'}. <Btn look="small" onClick={() => e.setView('routing')}>Show in Routing</Btn></>}</p>}
      </div>
      {plain ? <div><h3>Left and right</h3><p>They play directly. Correct them in EQ, connect and balance them in Routing.</p><p className="hint">With a subwoofer (2.1), its crossover, levels and distances are set here.</p></div> : <div>
        {many && <><h3 className="line">Upmix<Switch label="Upmix on" title="Switch it off to hear the difference (B)" on={u.upmix} onChange={(v) => change({ upmix: v })} /></h3>
          <Slide midi={['setup:centre', 'Upmix, centre']} name="Centre" title="How much of what both sides share, such as voices, moves into the centre" unit="%" min={0} max={100} step={1} value={Math.round(u.centre * 100)} disabled={!makes('C')} onSet={(v) => change({ centre: v / 100 })} />
          <Slide midi={['setup:surround', 'Upmix, surround']} name="Surround" title="How loud the room sound plays from the sides and the back. The top follows" unit="%" min={0} max={200} step={1} value={Math.round(u.surround * 100)} disabled={!makes('Ls') && !makes('Tl')} onSet={(v) => change({ surround: v / 100 })} />
          <div className="line even"><Check on={u.even} disabled={!upmix && !said} onChange={(even) => change({ even })} title={said ? 'As loud as the source on loudspeakers of its own, in ITU-R BS.1770' : 'Switching the upmix on and off then changes the sound, but not the loudness'}>{said ? `As loud as ${src!.format}` : 'As loud as stereo'}</Check>
            <b title="What VSC adds for that">{(upmix || said) && u.even && u.evenDb !== undefined ? `${u.evenDb > 0 ? '+' : ''}${u.evenDb.toFixed(1)} dB` : ''}</b></div>
          <p className="hint" role="status">{(upmix || said) && u.even && full ? 'The loudest peaks get turned down now. Lower the volume a little.'  : said ? `${upmix && src!.made.length ? `Adds what ${src!.format} does not have: ${src!.made.join(', ')}` : upmix ? `${src!.format} has all of these, so nothing is added` : `${src!.format} is mixed to these loudspeakers`}. The format is set in Routing.` : upmix ? `Makes every channel from stereo. The sound is ${Math.round(u.delayMs)} ms late.` : `Apps play each channel as it is, and stereo stays in front.${isLinux(e.remote.platform) ? '' : ' For 5.1 or 7.1 films, set that up for VSC in Audio MIDI Setup.'}`}</p></>}
        <h3>Bass</h3>
        <Slide midi={['setup:crossover', 'Crossover']} name="Crossover" title={bass ? 'Below this, the subwoofer plays' : 'Below this, only left and right play'} unit="Hz" min={40} max={200} step={5} value={Math.max(40, Math.round(u.crossover))} disabled={!bass && !upmix} onSet={(v) => change({ crossover: v })} />
        <p className="hint">{bass ? `Bass goes to the subwoofer${several ? 's' : ''}.` : `${u.sub ? 'The subwoofer is not connected, so ' : ''}${upmix ? 'bass stays in left and right.' : 'every loudspeaker plays its own bass.'}`.replace(/^./, (c) => c.toUpperCase())}</p>
        <h3>{NAMES[open]}</h3>
        <div className="line">
          <Btn on={u.solo === open} onClick={() => change({ solo: u.solo === open ? null : open })} title="Hear only this one">Solo</Btn>
          <Btn disabled={!s.wires.length} onClick={() => noise(open)} title={s.wires.length ? 'A short noise, to find out which one it is' : 'It is not connected to a channel'}>Noise</Btn>
        </div>
        {open !== 'Sub' && <label className="row slide"><span>Channel</span><select className="field" value={s.wires.length === 1 ? s.wires[0] : s.wires.length ? 'more' : 0} disabled={!u.outputs} onChange={(x) => connect(+x.target.value)} title="For several channels, connect it in Routing">
          {s.wires.length > 1 && <option value="more" disabled>{s.wires.join(' and ')}</option>}
          <option value={0}>Not connected</option>
          {channels.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></label>}
        <Slide midi={[`speaker:${open}`, NAMES[open]]} place={(at) => Math.max(0, posToDb(at) + 40) / 46} name="Level" title={open === 'Sub' ? 'Receivers and many subwoofers add 10 dB by themselves, so it starts at -10' : 'The level of this loudspeaker'} unit="dB" text={s.level <= OFF_DB ? 'Off' : undefined} min={-40} max={6} step={0.5} value={s.level} onSet={(level) => set({ level })} />
        <label className="row slide" title={s.placed || !s.wires.length ? 'From the loudspeaker to your seat. The sound of nearer ones waits, so that all arrive together' : `This channel has the distance of ${NAMES[u.outs.find((o) => o.channel === s.wires[0])?.plays[0] ?? open].toLowerCase()}`}><span>Distance</span><span className="num"><NumField label="Distance in cm" value={s.distance} min={10} max={2700} step={1} digits={0} disabled={!s.placed} onChange={(distance) => set({ distance })} />cm</span></label>
        {open !== 'Sub' && <label className="row slide" title="Its bass goes to the subwoofer below this"><span>Bass</span><select className="field" aria-label="Crossover of this loudspeaker" value={s.cut} disabled={!bass} onChange={(x) => set({ cut: +x.target.value })}>
          <option value={-1}>Common crossover, {Math.round(u.crossover)} Hz</option><option value={0}>Plays all of it</option>
          {[...new Set(s.cut > 0 ? [...CUTS, s.cut] : CUTS)].sort((a, b) => a - b).map((c) => <option key={c} value={c}>Own crossover, {Math.round(c)} Hz</option>)}</select></label>}
        {open === 'Sub' && <div className="subs" role="group" aria-label="Subwoofers">
          {u.subs.length > 0 && <div className="dim" aria-hidden="true"><span>Channel</span>{several && <><span>Level</span><span>Delay</span></>}</div>}
          {u.subs.map((t, i) => <div key={i} role="group" aria-label={`Subwoofer ${i + 1}`}>
            <select className="field" aria-label={`Channel of subwoofer ${i + 1}`} value={t.channel} onChange={(x) => setSubs(u.subs.map((o) => (o === t ? +x.target.value : o.channel)))}>
              {channels.filter((c) => c === t.channel || !wires('Sub').includes(c)).map((c) => <option key={c} value={c}>{label(c)}</option>)}</select>
            {several && <><label className="num"><NumField label={`Level of subwoofer ${i + 1} in dB`} value={t.level} min={-40} max={6} step={0.5} digits={1} onChange={(level) => setSub(t.channel, { level })} />dB</label>
            <label className="num"><NumField label={`Delay of subwoofer ${i + 1} in ms`} value={t.delay} min={0} max={80} step={0.1} digits={1} onChange={(delay) => setSub(t.channel, { delay })} />ms</label>
            <Btn look="view" on={t.phase} aria-label={`Subwoofer ${i + 1} phase inverted`} title="Inverts the phase" onClick={() => setSub(t.channel, { phase: !t.phase })}>Ø</Btn>
            <Btn look="view" on={t.back} aria-label={`Subwoofer ${i + 1} at the back wall`} title="It stands behind you. For absorbing the bass with it, see Measure" onClick={() => setSub(t.channel, { back: !t.back })}>Back</Btn>
            <Btn look="small" onClick={() => noise('Sub', t.channel)} title="A short noise, to find out which one it is" aria-label={`Noise from subwoofer ${i + 1}`}>Noise</Btn></>}
            <Btn look="small plain" onClick={() => setSubs(u.subs.filter((o) => o !== t).map((o) => o.channel))} aria-label={`Remove subwoofer ${i + 1}`} title="Undo brings it back"><Icon name="close" /></Btn>
          </div>)}
          <Btn disabled={!free.length} title={free.length ? 'On the next free channel' : 'All channels are taken'} onClick={() => setSubs([...wires('Sub'), free[0]])}>Add subwoofer</Btn>
        </div>}
      </div>}
    </div></section>}
  </>)
}
