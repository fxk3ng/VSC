import { useEffect, useMemo, useState } from 'react'
import { absorb, Box, even, judge, PLAIN, Plan, plan, Result, Set as Whole, subsOf, Trim, warm, wholeOf } from './bass'
import { FREQS, Window } from './measure'
import { baseOf, Item, measuredWith, Shots, Tune } from './library'
import { Measurements } from './Measured'
import { COLORS, LevelPlot } from './MeasurePlots'
import { named, whoOf } from './Recording'
import { sleep } from './sweeps'
import { Change, Setup } from './speakerSetup'
import { Btn, NumField } from './ui'
import type { Engine } from './useEngine'

// Sets the loudspeakers up from a measurement of all of them: levels, distances, crossover
// and how several subwoofers work together. The calculations are in bass.ts.

type Way = 'same' | 'even' | 'absorb'
const WAYS: [Way, string, string][] = [['same', 'Same signal', 'All subwoofers play the same'], ['even', 'All seats alike', 'Level, delay and phase of each, so that the bass is most alike at all seats'],
  ['absorb', 'Absorb', 'Those behind you take in the wave from the front, so the room does not boom']]

// What /api/speakers gets. Loudspeakers with the common crossover follow it.
const changeOf = (p: Plan): Change => ({ crossover: p.crossover, speakers: p.boxes.map(({ role, level, distance, phase, cut }) => ({ role, level, distance, phase, cut: role === 'Sub' || !p.subs.length || cut === p.crossover ? -1 : cut })), ...(p.subs.length && { subs: p.subs }) })
const near = (a: number, b: number, d = 0.06) => Math.abs(a - b) <= d
const inUse = (u: Setup, p: Plan) => {
  const c = changeOf(p)
  return (!p.subs.length || near(u.crossover, p.crossover)) && c.speakers!.every((s) => { const x = u.speakers.find((q) => q.role === s.role); return x && near(x.level, s.level!) && near(x.distance, s.distance!, 0.6) && x.phase === s.phase && near(x.cut, s.cut!) })
    && p.subs.every((s) => { const x = u.subs.find((q) => q.channel === s.channel); return x && near(x.level, s.level) && near(x.delay, s.delay) && x.phase === s.phase })
}

export default function SystemSetup({ e, u }: { e: Engine; u: Setup }) {
  const { lib } = e, here = e.output && e.pair > 1 ? `${e.output}#${e.pair}` : e.output, sets = lib.items.filter((i) => i.info.who.length)
  const item = sets.find((i) => i.name === e.setupFrom.name) ?? [...sets].filter((i) => i.info.output === here && i.info.places.length).sort((a, b) => +new Date(b.info.date) - +new Date(a.info.date))[0] ?? null
  useEffect(() => { lib.refresh().catch(() => {}) }, [])                                // another window may have measured
  const t = item?.info.tune, win = useMemo<Window>(() => ({ gateMs: t?.gateMs ?? 8, cycles: t?.cycles ?? 3 }), [t?.gateMs, t?.cycles]), key = item ? `${item.name}\n${item.info.date}` : ''
  const [file, setFile] = useState<{ key: string; shots: Shots } | null>(null)
  useEffect(() => {
    if (!item) return
    let on = true
    lib.shotsOf(item.name).then(async (shots) => { await warm(shots, win, () => on); if (on) setFile({ key, shots }) }, () => { if (on) setFile({ key, shots: {} }) })
    return () => { on = false }
  }, [key, win])
  const m = useMemo(() => (item && file?.key === key && Object.keys(file.shots).length ? wholeOf(item, file.shots) : null), [file, key, item?.info.places, item?.info.without])
  const change = (c: Partial<Tune>) => item && lib.change(item.name, { tune: c })
  return (
    <section className="panel settings measure" aria-label="From a measurement">
      <div><h2>Measurement</h2><div>
        <p className="dim">Of all loudspeakers, one after the other. With several places, the subwoofers can be made to suit all of them.</p>
        <Measurements e={e} items={sets} current={item} what="loudspeakers" onUse={(name) => e.setSetupFrom({ tab: 'measured', name })} />
        {item && !m && <p role="status">{file?.key === key ? 'This measurement cannot be read.' : 'Calculating…'}</p>}
      </div></div>
      {item && m && t && <Ways key={key} e={e} u={u} m={m} item={item} t={t} win={win} change={change} />}
    </section>
  )
}

function Ways({ e, u, m, item, t, win, change }: { e: Engine; u: Setup; m: Whole; item: Item; t: Tune; win: Window; change: (c: Partial<Tune>) => void }) {
  const subs = subsOf(m.who), many = subs.length > 1, now = whoOf(e), other = JSON.stringify(now) !== JSON.stringify(m.who), backs = subs.map((i) => !!u.subs.find((s) => s.channel === m.who[i].channel)?.back), backKey = backs.join()
  const base = useMemo(() => plan(m, subs.map(() => PLAIN), backs, t.near, win, t.cross || undefined), [m, win, t.near, t.cross]), hz = base.crossover
  const places = m.places.length, both = backs.some(Boolean) && !backs.every(Boolean)
  // One after the other, so that the page stays alive. Each keeps what it was calculated for.
  const [done, setDone] = useState<{ key: string; m: Whole; r: Partial<Record<Way, Result>> }>({ key: '', m, r: {} }), want = `${hz} ${backKey}`
  useEffect(() => {
    if (!many) return
    let on = true
    const r: Partial<Record<Way, Result>> = {}, put = (w: Way, trims: Trim[]) => { r[w] = judge(m, trims, hz); if (on) setDone({ key: want, m, r: { ...r } }) }
    const run = async () => {
      put('same', subs.map(() => PLAIN)); await sleep(0)
      if (both && on) { put('absorb', absorb(m, backs, hz)); await sleep(0) }
      if (places > 1 && on) { const x = await even(m, hz, () => sleep(0)); if (on) put('even', x) }
    }
    run()
    return () => { on = false }
  }, [m, want])
  const r = done.key === want && done.m === m ? done.r : {}, ready = !many || (!!r.same && (!both || !!r.absorb) && (places < 2 || !!r.even))
  const plans = useMemo(() => Object.fromEntries((many ? Object.entries(r) : [['same', null]]).map(([w, x]) => [w, plan(m, x ? (x as Result).trims : subs.map(() => PLAIN), backs, t.near, win, t.cross || undefined)])) as Partial<Record<Way, Plan>>, [r, m, win, t.near, t.cross])
  const plays = WAYS.map(([w]) => w).find((w) => plans[w] && inUse(u, plans[w]!)) ?? null, way = plays ?? ((t.way in plans ? t.way : 'same') as Way), p = plans[way]
  // The correction in EQ was made for one of these ways only.
  const [other_, setOther] = useState(false), corrected = measuredWith(baseOf(e.activePreset), [item])
  const use = (w: Way) => { if (w !== plays) setOther(true); change({ way: w }); if (plans[w]) e.setup.change(changeOf(plans[w]!)) }
  // A change of the distance or the crossover is heard at once, if this is what plays.
  const [follow, setFollow] = useState<Way | null>(null), set = (c: Partial<Tune>) => { setFollow(plays); change(c) }
  useEffect(() => { if (follow && ready && plans[follow]) { setFollow(null); if (!inUse(u, plans[follow]!)) e.setup.change(changeOf(plans[follow]!)) } }, [plans, ready])

  const shown = r[way], zero = r.same?.level ?? 0, line = (x: Result) => FREQS.map((_, i) => (i < x.db.length ? x.db[i] - zero : -90)), gain = r.same && r.even ? r.same.apart - r.even.apart : 0
  const title = (b: Box) => { const i = m.who.findIndex((w) => w.role === b.role); return b.role === 'Sub' && many ? 'Subwoofers' : named(m.who, i) }
  return (<>
    {many && <div><h2>Subwoofers</h2><div>
      <div className="line"><span className="dim">At the wall behind you:</span>{subs.map((i, k) => <Btn key={i} look="view" on={backs[k]} onClick={() => e.setup.change({ subs: [{ channel: m.who[i].channel, back: !backs[k] }] })}>{named(m.who, i)}</Btn>)}</div>
      <table className="ways"><thead><tr><th>Click to hear it</th><th>Seats differ by</th><th>Dies away in</th><th>Level</th></tr></thead><tbody>
        {WAYS.map(([w, name, about]) => { const x = r[w], no = w === 'even' && places < 2 ? 'Needs more than one position' : w === 'absorb' && !both ? 'Needs subwoofers in front and behind you' : ''
          return <tr key={w}><th scope="row"><Btn on={plays === w} className={w === way ? 'shown' : ''} disabled={!x || other} title={no || about} onClick={() => use(w)}>{name}</Btn></th>
            {no ? <td colSpan={3} className="dim">{no}</td> : !x ? <td colSpan={3} className="dim">Calculating…</td> : <><td>{places > 1 ? `${x.apart.toFixed(1)} dB` : '–'}</td><td>{Math.round(x.decay)} ms</td><td>{w === 'same' ? '0' : `${x.level - zero > 0 ? '+' : ''}${(x.level - zero).toFixed(1)}`} dB</td></>}</tr> })}
      </tbody></table>
      {shown && <LevelPlot upTo={200} name="Bass of all subwoofers against frequency" note={places > 1 ? 'dB. Shaded: how much the seats differ' : 'dB'} range={[20, hz]} spread={places > 1 ? FREQS.map((_, i) => shown.spread[i] ?? 0) : undefined}
        lines={[{ name: WAYS.find(([w]) => w === way)![1], color: COLORS.after, db: line(shown) }, ...(way !== 'same' && r.same ? [{ name: 'Same signal', color: COLORS.measured, db: line(r.same) }] : [])]} />}
      <p className="hint">{places > 1 && r.same && r.same.apart < 1 ? 'Your positions are close together, so the bass hardly differs between them. To suit several seats, measure “Sofa”. ' : r.even && gain < 0.5 ? 'Adjusting them hardly helps here: another place for one of them would. ' : ''}{both ? 'Absorbing works best with the same subwoofers at the same places on both walls. It holds up to about 170 Hz divided by the distance between two of them in metres.' : 'Calculated for this measurement. Resonances that remain are evened out by the correction in EQ.'}</p>
    </div></div>}
    <div><h2>Settings</h2><div>
      <div className="line"><label className="num">{named(m.who, Math.max(0, m.who.findIndex((w) => w.role !== 'Sub')))} loudspeaker to the microphone<NumField label="Distance to the microphone in cm" value={t.near} min={10} max={2000} step={1} digits={0} onChange={(v) => set({ near: v })} />cm</label>
        {subs.length > 0 && <label className="num">Crossover<NumField label="Crossover in Hz" value={hz} min={40} max={200} step={5} digits={0} onChange={(v) => set({ cross: v })} />Hz</label>}
        {t.cross > 0 && <Btn look="small" onClick={() => set({ cross: 0 })} title="From how low your loudspeakers play">As proposed</Btn>}</div>
      {p && <table><thead><tr><th></th><th>Plays from</th>{subs.length > 0 && <th>Crossover</th>}<th>Level</th><th>Distance</th></tr></thead><tbody>
        {p.boxes.map((b) => <tr key={b.role}><th scope="row">{title(b)}</th><td>{Math.round(b.from)} Hz</td>{subs.length > 0 && <td>{Math.round(b.cut)} Hz</td>}<td>{b.level.toFixed(1)} dB</td><td>{b.distance} cm{b.phase ? ', Ø' : ''}</td></tr>)}</tbody></table>}
      {p && subs.length > 0 && <p className="hint">The distance of the subwoofer also makes up for its own delay, so it can be longer than it is.</p>}
      {p?.turned.map((x) => <p key={x} className="warn">{named(m.who, m.who.findIndex((w) => w.role === x))} seems to be connected the wrong way round. Swap plus and minus at the loudspeaker, then measure again.</p>)}
      {p && p.short > 1 && <p className="warn">The subwoofer is too quiet by {Math.round(p.short)} dB. Turn it up at the subwoofer, then measure again.</p>}
      {p && p.fits < -2 && <p className="warn">Subwoofer and loudspeakers do not join well at {Math.round(hz)} Hz: {Math.abs(p.fits).toFixed(1)} dB are lost. Try another crossover.</p>}
      {plays && other_ && corrected && <p className="hint">The correction in EQ still belongs to the settings before. Go on with “Correct with EQ” to calculate it again.</p>}
      {other && <p className="warn">Other loudspeakers or channels are in use than in this measurement: {m.who.map((w, i) => `${named(m.who, i)} on ${w.channel}`).join(', ')}.</p>}
      <div className="line">
        <Btn className={plays || other ? '' : 'go'} disabled={!ready || !!plays || other} onClick={() => use(way)}>{plays ? 'These settings are in use' : 'Use these settings'}</Btn>
        <Btn className={plays ? 'go' : ''} disabled={!plays || e.switching} onClick={() => { e.toUse.current = { out: item.name, room: item.name }; e.setPart('device'); e.setTab('measured', 'device'); e.setView('eq') }} title="Then the correction of each loudspeaker and of the bass">Correct with EQ</Btn>
      </div>
    </div></div>
  </>)
}
