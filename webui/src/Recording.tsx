import { useEffect, useRef, useState } from 'react'
import { parseCalibration, Shot } from './measure'
import { infoFrom, Item, positions, Shots, TUNE, Who } from './library'
import { placesOf } from './oldStore'
import { sideways } from './placement'
import { seconds, sideName, sleep, Stopped, Sweeps, useSweeps } from './sweeps'
import { NAMES } from './speakerSetup'
import { Btn, Check, Choice, NumField } from './ui'
import type { Engine } from './useEngine'

// One measurement at several positions. It says where the microphone goes next,
// listens if it is there, and stores every position at once.

const PAUSE = 10
export type Spot = { x: number; y: number; n: number }    // cm from the centre, x to the right, y towards the loudspeakers
// The centre first, then row by row, there and back, so that the next one is never far.
export function grid(s: { cols: number; rows: number; step: number }): Spot[] {
  const at = Array.from({ length: s.cols * s.rows }, (_, i) => { const row = Math.floor(i / s.cols), k = i % s.cols, col = row % 2 ? s.cols - 1 - k : k; return { x: (col - (s.cols - 1) / 2) * s.step, y: ((s.rows - 1) / 2 - row) * s.step } })
  const c = at.reduce((m, p, i) => (Math.hypot(p.x, p.y) < Math.hypot(at[m].x, at[m].y) - 1e-6 ? i : m), 0)
  return [at[c], ...at.filter((_, i) => i !== c)].map((p, i) => ({ ...p, n: i + 1 }))
}
const GRIDS = { quick: { cols: 3, rows: 1, step: 15 }, seat: { cols: 3, rows: 3, step: 15 }, sofa: { cols: 5, rows: 1, step: 30 } } as const
type Kind = keyof typeof GRIDS | 'own'
const away = (x: number, y: number) => {
  const cm = (v: number) => `${+Math.abs(v).toFixed(1)} cm`
  return [x && `${cm(x)} ${x < 0 ? 'to the left' : 'to the right'}`, y && `${cm(y)} ${y > 0 ? 'towards the loudspeakers' : 'away from the loudspeakers'}`].filter(Boolean).join(' and ')
}
const where = ({ x, y }: Spot) => (x || y ? `from the centre ${away(x, y)}` : 'where your head usually is, at ear height')
export const trouble = (s: Shot, sub = false) => (s.snrDb < 20 ? 'Too quiet, or too noisy around you.' : s.distortion > (sub ? 0.3 : 0.1) ? `The loudspeaker distorts (${Math.round(s.distortion * 100)} %). Measure at a lower level.` : '')
const key = (p: { x: number; y: number }, ch: number) => `${+p.x.toFixed(1)},${+p.y.toFixed(1)}:${ch}`

// With a subwoofer or more than two: every channel that plays something. The first two are left and right.
export const whoOf = (e: Engine): Who[] => e.outs.flatMap((o) => (o.plays.length ? [{ role: o.plays[0], channel: o.channel }] : []))
export const named = (who: Who[], i: number) => { const { role } = who[i], all = who.filter((w) => w.role === role); return NAMES[role] + (all.length > 1 ? ` ${all.indexOf(who[i]) + 1}` : '') }

export const Troubles = ({ sw, lib }: { sw: Sweeps; lib: Engine['lib'] }) => {
  const error = sw.error || lib.error
  return error ? <div className="note" role="alert">{error} <Btn look="small" onClick={() => { sw.setError(''); lib.setError('') }}>OK</Btn></div> : null
}
export const Running = ({ sw }: { sw: Sweeps }) => sw.now && <><p role="status" className="do">{sw.now.text}</p><progress max={1} value={sw.now.progress} aria-label="Progress" /><Btn look="mute" on onClick={() => { sw.stop.current = true }}>Stop</Btn></>

export const canPlay = (e: Engine) => !!e.connected && !!e.output
export const OutputRow = ({ e, warn }: { e: Engine; warn?: string }) => (
  <div><h2>Output</h2><div className="line">
    {!canPlay(e) ? <><span>No output is open. Choose your loudspeakers in Settings.</span><Btn onClick={() => e.setShowSettings(true)}>Settings</Btn></>
        : <><span>{e.playsOn}</span>{warn && <span className="warn">{warn}</span>}</>}
  </div></div>
)

export function MicRow({ e, sw, cal, setCal }: { e: Engine; sw: Sweeps; cal: Sweeps['s']['cal']; setCal: (c: Sweeps['s']['cal']) => void }) {
  const { s, mic } = sw, busy = !!sw.now, file = useRef<HTMLInputElement>(null)
  const read = (f?: File) => { if (f) f.text().then((t) => { setCal({ name: f.name, db: parseCalibration(t) }); sw.setError('') }).catch((x) => sw.setError(x.message)) }
  return (
    <div>
      <h2>Microphone</h2>
      <div>
        <div className="line">
          <select className="field" aria-label="Measurement microphone" value={mic ? s.mic : ''} disabled={busy} onChange={(x) => sw.set({ mic: x.target.value, micChannel: 0, level: null })} style={{ width: 280 }}>
            <option value="">Choose a microphone</option>
            {e.inputDevices.map((d) => <option key={d.uid} value={d.uid}>{d.name}</option>)}
          </select>
          {mic && mic.inputChannels > 1 && <select className="field" aria-label="Input" value={s.micChannel} disabled={busy} onChange={(x) => sw.set({ micChannel: +x.target.value, level: null })}>
            {Array.from({ length: mic.inputChannels }, (_, i) => <option key={i} value={i}>Input {i + 1}</option>)}</select>}
          <Btn disabled={busy} onClick={() => file.current?.click()} title="The text file that comes with a measurement microphone">{cal ? 'Change calibration' : 'Load calibration'}</Btn>
          {cal ? <><span>{cal.name}</span><Btn look="small" disabled={busy} onClick={() => setCal(null)}>Remove</Btn></> : <span className="dim">Without it, errors of the microphone end up in the correction.</span>}
          <input ref={file} type="file" hidden accept=".txt,.cal,.csv,.frd" aria-label="Calibration file" onChange={(x) => { read(x.target.files?.[0]); x.target.value = '' }} />
        </div>
        {mic && (mic.uid === 'BuiltInMicrophoneDevice' || /macbook|imac|built-in/i.test(mic.name)) && <p className="hint warn">A built-in microphone is too close to the loudspeakers. Better use a separate one.</p>}
      </div>
    </div>
  )
}

// first: position 1, if the assistant has just measured it.
export default function Recording({ e, here, device, name, setName, onUse, first }: { e: Engine; here: string; device: string; name: string; setName: (n: string | null) => void; onUse: (n: string) => void; first?: Shots }) {
  const { lib } = e, sw = useSweeps(e), { s, mic, now } = sw, guided = !!lib.guide
  const item: Item | undefined = lib.items.find((i) => i.name === name)
  const [shots, setShots] = useState<Shots>({})
  const [pick, setPick] = useState<number | null>(null)
  const [last, setLast] = useState<{ n: number; fine: boolean } | null>(null)              // measured a moment ago. fine: kept in spite of a problem
  const [typed, setTyped] = useState<string | null>(null), [own, setOwn] = useState(false)
  const shotsNow = useRef(shots), stored = useRef<string | null>(null), begun = useRef(false)
  shotsNow.current = shots; stored.current = item ? item.name : null
  useEffect(() => {
    if (!item) { if (first && !set && !begun.current) { begun.current = true; const x = { ...first }; setShots((shotsNow.current = x)); setLast({ n: 1, fine: true }); save(x).catch((q) => sw.setError((q as Error).message)) } return }
    let on = true
    sw.set({ cols: item.info.cols, rows: item.info.rows, step: item.info.step })
    lib.shotsOf(item.name).then((d) => { if (on) setShots(d) }, () => {})
    return () => { on = false }
  }, [])

  // Once begun, a measurement stays with its loudspeakers.
  const now_ = whoOf(e), who = item ? item.info.who : now_, set = who.length > 0, subs = set ? who.map((w) => w.role === 'Sub') : undefined, many = who.length > 2
  const channels = set ? who.map((_, i) => i) : e.numChannels >= 2 ? [0, 1] : [0], side = (ch: number) => (set ? named(who, ch) : sideName(ch, channels.length)), stereo = !set || (who[0].role === 'L' && who[1]?.role === 'R')
  const spots = grid(s), stand = lib.stands[here], place = stand?.trials.length ? stand.place : null
  const done = (p: Spot, all: Shots = shots) => channels.every((ch) => all[key(p, ch)])
  // Which loudspeaker arrives first tells how far to the side the microphone is. Position 1 is the centre by definition.
  const off = (p: Spot, all: Shots) => {
    const of = (q: { x: number; y: number }) => { const [l, r] = [0, 1].map((ch) => all[key(q, ch)]); return l?.at && r?.at ? r.at - l.at : null }
    const centre = of({ x: 0, y: 0 }), here = of(p)
    return !place || !stereo || centre === null || here === null ? 0 : sideways(place, here - centre, p.y) - p.x
  }
  const issues = (p: Spot, all: Shots = shots) => {
    if (!done(p, all)) return []
    const d = Math.round(off(p, all))
    return [...channels.flatMap((ch) => { const t = trouble(all[key(p, ch)], subs?.[ch]); return t ? [`Position ${p.n}, ${side(ch)}: ${t}`] : [] }),
      ...(Math.abs(d) > Math.max(5, s.step / 3) ? [`Position ${p.n}: microphone about ${Math.abs(d)} cm too far to the ${d < 0 ? 'left' : 'right'}.`] : [])]
  }
  const again = last && !last.fine ? spots.find((p) => p.n === last.n && issues(p).length) : undefined
  const next = (pick !== null && spots.find((p) => p.n === pick)) || again || spots.find((p) => !done(p)), from = last && spots.find((p) => p.n === last.n)
  // More positions only with the same loudspeakers.
  const other = !!item && ((!!item.info.output && item.info.output !== here) || JSON.stringify(who) !== JSON.stringify(now_))
  const setGrid = (p: Partial<{ cols: number; rows: number; step: number }>) => { sw.set(p); setPick(null); setLast(null); if (item) lib.change(item.name, p) }
  const kind: Kind = own ? 'own' : (Object.keys(GRIDS) as (keyof typeof GRIDS)[]).find((k) => GRIDS[k].cols === s.cols && GRIDS[k].rows === s.rows && GRIDS[k].step === s.step) ?? 'own'
  const cal = item ? item.info.cal : s.cal
  const setCal = (c: typeof cal) => { sw.set({ cal: c }); if (item) lib.change(item.name, { cal: c }) }

  const save = async (all: Shots) => {
    const old = lib.items.find((i) => i.name === stored.current)?.info
    const info = infoFrom({ date: new Date().toISOString(), loudspeaker: device, output: here, mic: mic?.name ?? '', cal, cols: s.cols, rows: s.rows, step: s.step, places: placesOf(all), without: old?.without, tune: old?.tune ?? TUNE, who })
    const got = await lib.store(stored.current ?? lib.free(name), info, all, !!stored.current)
    stored.current = got; setName(got)
  }
  const go = (from: Spot, q: Spot) => `Move the microphone ${away(q.x - from.x, q.y - from.y)}`
  const measure = (begin: Spot, on: boolean) => sw.session(async () => {
    for (let p: Spot | undefined = begin; p;) {
      const spot: Spot = p
      const got = await sw.measure(set ? who.map((w) => e.outs.findIndex((o) => o.channel === w.channel)) : channels, `Position ${spot.n} of ${spots.length}: ${many ? `${who.length} loudspeakers, one after the other` : channels.length > 1 ? 'first the left, then the right loudspeaker' : 'the loudspeaker plays'}. Please be quiet`, subs)
      setShots((shotsNow.current = { ...shotsNow.current, ...Object.fromEntries(got.map((x, ch) => [key(spot, ch), x])) })); setPick(null); setLast({ n: spot.n, fine: false })
      await save(shotsNow.current).catch((x) => { throw new Error(`${(x as Error).message} This position is lost when you leave; measure it again to try once more.`) })
      const q: Spot | undefined = spots.find((x) => !done(x, shotsNow.current))
      if (!on || !q || issues(spot, shotsNow.current).length) break
      for (let left = PAUSE; left > 0; left--) {
        for (let k = 0; k < 10; k++) { if (sw.stop.current) throw new Stopped(); await sleep(100) }
        sw.setNow({ text: `${go(spot, q)}. Position ${q.n} starts in ${left - 1} s`, progress: 1 - left / PAUSE })
      }
      p = q
    }
  })
  const rename = async () => {
    const to = typed?.trim(); setTyped(null)
    if (!to || to === name) return
    if (!item) { setName(lib.free(to)); return }
    const got = await lib.rename(name, to)
    if (got) { e.renamed(name, got); setName(got) }
  }

  const about = (n: number) => { const m = Math.round(n * (seconds(channels.length) + PAUSE) / 60); return m > 1 ? `About ${m} minutes` : 'About a minute' }                     // with the time to move the microphone
  const problems = spots.flatMap((p) => (p === again ? [] : issues(p))), count = spots.filter((p) => done(p)).length, busy = !!now
  const ready = canPlay(e) && !!mic, sorted = [...spots].sort((a, b) => b.y - a.y || a.x - b.x)
  const at = (p: Spot) => { const i = sorted.indexOf(p); return [i % s.cols * 50 + 22, Math.floor(i / s.cols) * 50 + 22] }
  // From where the microphone is to where it goes next, between the edges of the two buttons.
  const arrow = () => {
    if (!from || !next || from === next) return ''
    const [a, b] = [at(from), at(next)], d = Math.hypot(b[0] - a[0], b[1] - a[1]), cut = Math.min(18, d / 2 - 8), p = (o: number[], q: number[]) => o.map((v, i) => v + (q[i] - v) * cut / d)
    return `M${p(a, b)}L${p(b, a)}`
  }
  return (<>
    <div className="tools">
      {!guided && <Btn disabled={busy || !lib.items.length} onClick={() => setName(null)}>All measurements</Btn>}
      <input className="field" aria-label="Name of the measurement" title="Also the name of its file" maxLength={80} value={typed ?? name} disabled={busy} style={{ width: 300, fontWeight: 600 }} onChange={(x) => setTyped(x.target.value)} onBlur={rename}
        onKeyDown={(x) => { if (x.key === 'Enter') x.currentTarget.blur(); if (x.key === 'Escape') setTyped(null) }} />
      <span className="dim">{item ? `${positions(item.info.places.length)}, stored` : 'Stored with its first position'}</span><span className="grow" />
      {item && <Btn className={next ? '' : 'go'} disabled={busy || e.switching || !item.info.places.length} onClick={() => onUse(item.name)} title={set ? 'Set levels, distances and bass with it' : 'Correct loudspeaker and room with it'}>Use this measurement</Btn>}
    </div>
    <Troubles sw={sw} lib={lib} />
    <section className="panel settings measure" aria-label="Measurement">
      {!(guided && ready) && <><OutputRow e={e} warn={other ? `This was measured with ${(item!.info.output !== here && item!.info.loudspeaker) || 'other loudspeakers or channels'}. Switch to ${item!.info.output !== here ? 'it' : 'them'} to measure more positions, or start a new measurement.` : undefined} />
        <MicRow e={e} sw={sw} cal={cal} setCal={setCal} /></>}
      <div>
        <h2>Positions</h2>
        <div>
          <div className="line">
            <Choice label="Where you listen" look="view" value={kind} onPick={(k) => { if (busy) return; setOwn(k === 'own'); if (k !== 'own') setGrid(GRIDS[k]) }}
              options={[['quick', 'Quick', `3 positions side by side. ${about(3)}`], ['seat', 'One seat', `9 positions around your head. ${about(9)}. Recommended`], ['sofa', 'Sofa', `5 positions over 1.2 m, for more than one person. ${about(5)}`], ['own', 'Own grid', 'Any grid of up to 25 positions']]} />
            {kind === 'own' && <><label className="num"><NumField label="Positions side by side" value={s.cols} min={1} max={5} step={1} digits={0} disabled={busy} onChange={(v) => setGrid({ cols: Math.round(v) })} />side by side</label>
              <label className="num"><NumField label="Positions front to back" value={s.rows} min={1} max={5} step={1} digits={0} disabled={busy} onChange={(v) => setGrid({ rows: Math.round(v) })} />front to back</label>
              <label className="num"><NumField label="Distance between positions in cm" value={s.step} min={2} max={100} step={1} digits={0} disabled={busy} onChange={(v) => setGrid({ step: v })} />cm apart</label></>}
            {kind !== 'own' && <span className="dim">{kind === 'quick' ? '3 positions in a row, 15 cm apart' : kind === 'seat' ? '9 positions around your head, 15 cm apart' : '5 positions in a row, 30 cm apart'}</span>}
          </div>
          <div className="spots">
            <div>
              <div className="dim">Loudspeakers</div>
              <div className="grid" role="group" aria-label="Positions" style={{ gridTemplateColumns: `repeat(${s.cols}, 44px)` }}>
                {sorted.map((p) => {
                  const bad = issues(p).length > 0
                  return <Btn key={p.n} look="view" on={next === p} disabled={busy} className={bad ? 'bad' : done(p) ? 'ok' : ''} aria-label={`Position ${p.n}${bad ? ', problem' : done(p) ? ', measured' : ''}`} title={where(p)} onClick={() => setPick(p.n)}>{p.n}{bad ? ' !' : done(p) ? ' ✓' : ''}</Btn>
                })}
                {arrow() && <svg width={s.cols * 50 - 6} height={s.rows * 50 - 6} aria-hidden="true"><defs><marker id="tip" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="4" markerHeight="4" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#eceded" /></marker></defs><path d={arrow()} stroke="#eceded" strokeWidth={3} markerEnd="url(#tip)" /></svg>}
              </div>
              <div className="dim">You</div>
            </div>
            <div className="grow">
              {now ? <Running sw={sw} /> : <>
                {again && <p className="warn" role="status">{issues(again).join(' ')}</p>}
                <p className="do">{again ? `Measure position ${again.n} again?` : !next ? 'All positions are measured' : !count ? <>Put the microphone at <b>position {next.n}</b></> : from && from !== next ? `Position ${next.n} of ${spots.length}: ${go(from, next).replace(/^M/, 'm')}` : <>Position {next.n} of {spots.length}</>}</p>
                <p>{next ? `${where(next).replace(/^./, (c) => c.toUpperCase())}.${next.x || next.y ? ' Same height, same direction.' : ''}` : 'Now “Use this measurement”, or click a position to repeat it.'}</p>
                <div className="line">
                  {next && <Btn className="go" disabled={other || !ready} onClick={() => measure(next, s.auto)}>Measure position {next.n}{again ? ' again' : ''}</Btn>}
                  {again && <Btn onClick={() => setLast({ n: again.n, fine: true })}>Keep it and go on</Btn>}
                  <Check on={s.auto} onChange={(auto) => sw.set({ auto })}>Go on by itself after {PAUSE} s</Check>
                </div>
                <p className="dim">{Math.round(seconds(channels.length))} s per position{many ? `, ${who.length} loudspeakers` : ''}. Other sound pauses. Do not stand in the way.</p>
                <div className="line">
                  <label className="num"><NumField label="Level of the sweep in dB" value={s.level ?? -30} min={-60} max={-6} step={1} digits={0} disabled={s.level === null} onChange={(level) => sw.set({ level })} />dB level</label>
                  <Check on={s.level === null} onChange={(on) => sw.set({ level: on ? null : -30 })} title="Starts quietly and goes up only as far as needed">Find the level by itself</Check>
                </div>
              </>}
              {problems.map((t) => <p key={t} className="warn">{t}</p>)}
            </div>
          </div>
        </div>
      </div>
    </section>
  </>)
}
