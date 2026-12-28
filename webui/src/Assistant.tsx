import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import { hzText } from './EqPlot'
import Furniture from './Furniture'
import type { Stand } from './library'
import { COLORS, LevelPlot } from './MeasurePlots'
import { angle, atAll, BASS, calibrate, explain, Fit, Found, holes, LIMIT, listen, Move, Place, propose, Room, ROOM, roughly, SOUND, suggest, Surface, Trial, uneven } from './placement'
import Recording, { canPlay, MicRow, OutputRow, Running, trouble, Troubles } from './Recording'
import { reverb } from './reverb'
import RoomPlan, { SidePlan } from './RoomPlan'
import { cornersOf, fits, gaps, mirrored, sees, Shape, shaped, shapeOf, spots, turned } from './roomShape'
import { useSweeps } from './sweeps'
import { Btn, Choice, ConfirmBtn, NumField } from './ui'
import type { Engine } from './useEngine'

// From the empty room to the finished measurement: where loudspeakers and seat
// should stand, a look at what the room does there, what to move, which furniture
// helps, and then the measurement at several positions. All calculations are in placement.ts.

const STEPS = ['Room', 'Microphone', 'Check', 'Furniture', 'Measure']
const EVEN = 3                                               // dB; the best places in calculated rooms have about 2.7
const BELIEVED = 0.3                                         // below, the calculated room has nothing to do with the real one
const SMALL = 120                                            // Hz: loudspeakers that begin here leave no bass to the room

const Row = ({ title, children }: { title: string; children: React.ReactNode }) => <div><h2>{title}</h2><div>{children}</div></div>
const Num = ({ label, after, value, min, max, set, name, disabled }: { label: string; after: string; value: number; min: number; max: number; set: (v: number) => void; name?: string; disabled?: boolean }) =>
  <label className="num">{label}<NumField label={name ?? `${label} in cm`} value={value} min={min} max={max} step={1} digits={0} disabled={disabled} onChange={set} />{after}</label>

// What can be said about a place without measuring.
function rules(r: Room, p: Place): { ok: boolean; text: string }[] {
  const g = gaps(r, p), c = cornersOf(r), [left, right, ear] = spots(p), a = angle(p), off = (g.left - g.right) / 2, tilt = Math.atan2(p.high - p.ear, Math.hypot(p.seat, p.base / 2)) * 180 / Math.PI, part = (p.wall + p.seat) / r.length
  return [
    ...(sees(c, left, ear) && sees(c, right, ear) ? [] : [{ ok: false, text: 'A wall is between a loudspeaker and your seat' }]),
    ...(g.front < r.depth ? [{ ok: false, text: `The loudspeakers are ${r.depth} cm deep and do not fit behind their front` }] : []),
    a < 50 ? { ok: false, text: `${a.toFixed(0)}° between the loudspeakers: move them apart (60° is ideal)` } : a > 70 ? { ok: false, text: `${a.toFixed(0)}° between the loudspeakers: move them together (60° is ideal)` } : { ok: true, text: `${a.toFixed(0)}° between the loudspeakers (60° is ideal)` },
    Math.abs(off) > 10 ? { ok: false, text: `${Math.abs(off).toFixed(0)} cm too far to the ${off < 0 ? 'left' : 'right'}: the sides sound different` } : { ok: true, text: 'Centred between the side walls' },
    Math.abs(tilt) > 10 ? { ok: false, text: `Loudspeakers ${Math.abs(tilt).toFixed(0)}° ${tilt > 0 ? 'above' : 'below'} your ears (10° at most)` } : { ok: true, text: 'Loudspeakers at ear height' },
    g.back < 100 ? { ok: false, text: `${Math.round(g.back)} cm to the wall behind you: the bass booms (150 cm is better)` } : { ok: true, text: `${Math.round(g.back)} cm free behind you` },
    ...(!r.corners.length && Math.abs(part - 0.5) < 0.05 ? [{ ok: false, text: `You sit in the middle of the room: ${Math.round(SOUND * 100 / 2 / r.length)} Hz is missing there` }] : []),
  ]
}
const same = (a: Place, b: Place) => (Object.keys(a) as (keyof Place)[]).every((k) => a[k] === b[k])

const some = (v: number, more: string, less: string) => (Math.round(v) ? [`${Math.abs(Math.round(v))} cm ${v > 0 ? more : less}`] : [])
const and = (x: string[]) => (x.length > 1 ? `${x.slice(0, -1).join(', ')} and ${x[x.length - 1]}` : x[0] ?? '')
export function describe(a: Place, b: Place): string {
  const wall = b.wall - a.wall, seat = b.wall + b.seat - a.wall - a.seat, boxes = [...some(wall, 'away from the wall', 'towards the wall'), ...some(b.base - a.base, 'further apart', 'closer together')]
  const text = [boxes.length && `the loudspeakers ${and(boxes)}`, ...some(seat, 'back', 'forward').map((t) => `your seat ${t}`)].filter(Boolean) as string[]
  return text.length ? `Move ${and(text)}` : 'Leave everything where it is'
}

const SHAPES: [Shape, string][] = [['rect', 'Rectangle'], ['L', 'L-shape'], ['T', 'T-shape'], ['U', 'U-shape'], ['cut', 'Cut corner']]
const Icon = ({ shape }: { shape: Shape }) => { const r = shaped({ ...ROOM, width: 160, length: 160 }, shape); return <svg width={18} height={18} viewBox="-8 -8 176 176" aria-hidden="true"><path d={`M${cornersOf(r).map((c) => c.join(' ')).join('L')}Z`} fill="none" stroke="currentColor" strokeWidth={15} strokeLinejoin="round" /></svg> }

const SURFACES: Record<Surface, [string, string]> = {
  front: ['the wall behind the loudspeakers', 'An absorber there helps.'],
  back: ['the wall behind you', 'Move away from it, or put a bookshelf or an absorber there.'],
  left: ['a wall on the left', 'A thick curtain, a bookshelf or an absorber there helps, or sitting closer to the loudspeakers.'],
  right: ['a wall on the right', 'A thick curtain, a bookshelf or an absorber there helps, or sitting closer to the loudspeakers.'],
  floor: ['the floor', 'A thick carpet there helps.'],
  ceiling: ['the ceiling', 'An absorber there helps, or sitting closer to the loudspeakers.'],
  desk: ['the desk', 'Move the loudspeakers to its front edge, or raise them.'],
}
function reflection(f: Found) {
  return { who: f.sides.length > 1 ? 'Both' : f.sides[0] ? 'Right' : 'Left', what: `${f.db.toFixed(0)} dB after ${f.ms.toFixed(1)} ms`, from: f.from ? `Probably ${SURFACES[f.from.surface][0]}. ${SURFACES[f.from.surface][1]}` : `No wall fits. Look for something that makes the way ${Math.round(f.far * 100)} cm longer, such as a screen or a shelf.` }
}

// Takes about half a second, so it waits until the page is drawn.
type Advice = { fit: Fit; moves: Move[] }
function useAdvice(room: Room, trials: Trial[], on: boolean): Advice | null {
  const [a, setA] = useState<{ key: string; is: Advice } | null>(null), key = JSON.stringify([room, trials.map((t) => t.date)])
  useEffect(() => {
    if (!on || !trials.length || !fits(room, trials[trials.length - 1].place)) return
    const t = window.setTimeout(() => { const last = trials[trials.length - 1], fit = calibrate(room, trials.filter((x) => fits(room, x.place)).slice(-4)); setA({ key, is: { fit, moves: fit.trust < BELIEVED || fit.from >= SMALL ? [] : suggest(room, last, fit) } }) }, 60)
    return () => window.clearTimeout(t)
  }, [key, on])
  return a?.key === key ? a.is : null
}

// The proposal for a room. Until it is there: a triangle at the widest wall.
export function useIdea(room: Room): { idea: Place; busy: boolean } {
  const key = JSON.stringify([cornersOf(room), room.height, room.depth, room.desk]), [a, setA] = useState<{ key: string; place: Place } | null>(null)
  useEffect(() => { if (a?.key === key) return; const t = window.setTimeout(() => setA({ key, place: propose(room) }), 150); return () => window.clearTimeout(t) }, [key])
  return a?.key === key ? { idea: a.place, busy: false } : { idea: a && fits(room, a.place) ? a.place : roughly(room), busy: true }
}

export default function Assistant({ e, here, device, onUse }: { e: Engine; here: string; device: string; onUse: (n: string) => void }) {
  const { lib } = e, guide = lib.guide!, { step, plan } = guide, sw = useSweeps(e), busy = !!sw.now
  // Other loudspeakers are usually in the same room.
  const stand: Stand = lib.stands[here] ?? lib.stands[''] ?? { room: Object.values(lib.stands)[0]?.room ?? ROOM, place: null, trials: [] }, { room, trials } = stand
  const { idea, busy: thinking } = useIdea(room), place = stand.place ?? idea
  const now = trials[trials.length - 1] as Trial | undefined, advice = useAdvice(room, trials, step === 2)
  const to = (n: number) => lib.setGuide({ ...guide, step: n, plan: undefined })
  const put = (x: Partial<Stand>) => lib.setStand(here, { ...stand, ...x })
  // What was there before the last changes to room and places.
  const past = useRef<Stand[]>([]), [, redraw] = useState(0), begin = () => { past.current = [...past.current, stand].slice(-50); redraw((n) => n + 1) }
  const back = () => { const x = past.current.pop(); if (x) lib.setStand(here, x) }
  const setRoom = (x: Partial<Room>) => { begin(); put({ room: { ...room, ...x } }) }, setPlace = (x: Partial<Place>) => { begin(); put({ place: { ...place, ...x } }) }
  // Another outline: places that still fit are kept. At another wall nothing that was measured is worth anything.
  const outline = (r: Room, other: boolean) => { begin(); put({ room: r, place: stand.place && !other && fits(r, stand.place) ? stand.place : null, trials: other ? [] : trials }) }
  const shape = shapeOf(room), ok = fits(room, place)
  const ready = canPlay(e) && !!sw.mic, may = [true, ok, ok && ready, ok, ok && ready]

  const look = (at: Place, then = 2) => sw.session(async () => {
    const shots = await sw.measure([0, 1], 'At your seat: first the left, then the right loudspeaker. Please be quiet')
    const t: Trial = { ...listen(shots, at, sw.mic?.name ?? '', sw.s.cal?.db), rt: reverb(shots) }
    lib.setStand(here, { ...stand, place: at, trials: [...trials, t].slice(-12) })
    lib.setGuide({ step: then, shots: { '0,0:0': shots[0], '0,0:1': shots[1] } })
  })
  const moved = !!now && !same(now.place, place)
  const next = (n: number, text: string, go = true) => <Btn className={go ? 'go' : ''} disabled={!may[n] || busy} onClick={() => to(n)}>{text}</Btn>

  return (<>
    <div className="tools head">
      <h2>Setup assistant</h2>
      <nav className="steps-bar" aria-label="Steps">{STEPS.map((t, i) => <button key={t} type="button" className="tab" aria-current={i === step ? 'step' : undefined} disabled={busy || !may[i] || (i > 2 && !trials.length)} onClick={() => to(i)}>{i + 1} {t}</button>)}</nav>
      <span className="acts"><Btn disabled={busy} onClick={() => lib.setGuide(null)} title="Everything you entered is kept">Close</Btn></span>
    </div>
    {step === 4 ? <Recording e={e} here={here} device={device} name={guide.name ?? lib.free(e.pair > 1 ? `${device} ${e.pair}-${e.pair + 1}` : device)} setName={(name) => lib.setGuide({ step: 4, shots: guide.shots, name: name ?? undefined })} onUse={onUse} first={moved ? undefined : guide.shots} /> : <>
      <Troubles sw={sw} lib={lib} />
      <section className="panel settings measure" aria-label={STEPS[step]}>
        {step === 0 && <div className="room">
          <div className="tools">
            <div className="group" role="group" aria-label="Shape of the room">{SHAPES.map(([x, text]) => <Btn key={x} look="view" on={shape === x} onClick={() => { if (shape !== x) outline(shaped(room, x), false) }}><Icon shape={x} />{text}</Btn>)}</div>
            <Btn onClick={() => outline(turned(room), true)} title="Puts the loudspeakers at the next wall">Turn</Btn><Btn disabled={shape === 'rect'} onClick={() => outline(mirrored(room), true)}>Mirror</Btn><Btn disabled={!past.current.length} onClick={back}>Undo</Btn>
          </div>
          <div className="beside">
            <div className="draw">
              <RoomPlan room={room} place={place} ghost={same(place, idea) || thinking ? null : idea} edit={{ begin, place: (p) => put({ place: p }), room: (m, from) => { const by = (p: Place): Place => ({ ...p, left: p.left + m.dx, wall: p.wall + m.dy }); put({ room: m.room, place: stand.place && by(from.place), trials: past.current[past.current.length - 1].trials.map((t) => ({ ...t, place: by(t.place) })) }) } }} />
              <p className="hint">Drag walls, loudspeakers and seat, or type the numbers (cm).{!same(place, idea) && !thinking && ' Dashed: the proposal.'}</p>
            </div>
            <div>
              {!ok ? <p className="warn">Loudspeakers or seat are outside the room.</p> : <>
                <p className="do">{same(place, idea) || !stand.place ? 'A good start for this room' : 'Your placement'}</p>
                <ul className="rules">{rules(room, place).map((x) => <li key={x.text} className={x.ok ? 'ok' : 'bad'}>{x.text}</li>)}</ul></>}
              <SidePlan room={room} place={place} onRoom={setRoom} onPlace={setPlace} />
              <div className="line"><span className="dim">Loudspeakers</span><Choice label="The loudspeakers stand" look="view" value={room.desk ? 'desk' : 'free'} onPick={(v) => setRoom({ desk: v === 'desk' })} options={[['free', 'Free'], ['desk', 'On a desk']]} />
                <Num label="" after="cm deep" name="Depth of the loudspeakers in cm" value={room.depth} min={3} max={100} set={(depth) => setRoom({ depth })} /></div>
              <div className="line"><span className="dim">Can move:</span><Num label="loudspeakers" after="cm" name="Loudspeakers can move, in cm" value={room.moveBoxes} min={0} max={150} set={(moveBoxes) => setRoom({ moveBoxes })} />
                <Num label="seat" after="cm" name="The seat can move, in cm" value={room.moveSeat} min={0} max={150} set={(moveSeat) => setRoom({ moveSeat })} /></div>
              <div className="line">{next(1, 'Next: microphone')}<Btn disabled={!stand.place || same(place, idea)} onClick={() => { begin(); put({ place: null }) }}>Use the proposal</Btn></div>
            </div>
          </div>
        </div>}

        {step === 1 && <>
          <OutputRow e={e} /><MicRow e={e} sw={sw} cal={sw.s.cal} setCal={(cal) => sw.set({ cal })} />
          <Row title="Set it up">
            <ol className="todo">
              <li>On a stand <b>where your head is</b>, {place.ear} cm high.</li>
              <li>Pointing up if the calibration is for 90°, at the loudspeakers if it is for 0°.</li>
              <li>Quiet room, usual volume.</li>
            </ol>
            <div className="line">{next(2, 'Next: check the placement')}{!ready && <span className="dim">{canPlay(e) ? 'Choose a microphone first.' : 'Choose an output first.'}</span>}</div>
          </Row>
        </>}

        {step === 2 && (busy ? <Row title="Listening"><Running sw={sw} /></Row>
          : plan ? <Row title="Move">
            <div className="beside"><div className="draw small"><RoomPlan room={room} place={plan} ghost={place} /><p className="hint">Dashed: where things are now.</p></div>
              <div><p className="do">{describe(place, plan)}</p>
                <p>Turn the loudspeakers towards your head again. The microphone goes with your seat.</p>
                <p className="hint">Not exactly there? Correct it under Room, then measure.</p>
                <div className="line"><Btn className="go" disabled={!ready} onClick={() => look(plan)}>Done, measure again</Btn><Btn onClick={() => lib.setGuide({ ...guide, plan: undefined })}>Leave it as it was</Btn></div></div></div>
          </Row>
          : !now || moved ? <Row title="At your seat">
            <p className="do">{now ? 'Something was moved: measure again' : 'Is the microphone where your head is?'}</p>
            <p>One sweep from each loudspeaker, starting quietly. Other sound pauses.</p>
            <div className="line"><Btn className="go" disabled={!ready || !ok} onClick={() => look(place)}>Measure here</Btn>{!ready && <><span className="warn">{canPlay(e) ? 'No microphone is chosen.' : 'VSC does not play on loudspeakers at the moment.'}</span><Btn onClick={() => to(1)}>Microphone</Btn></>}</div>
          </Row>
          : <Result room={room} stand={stand} now={now} advice={advice} shots={guide.shots} onTry={(p) => lib.setGuide({ ...guide, plan: p })} onAgain={() => look(place)} ready={ready} onNext={() => to(3)} onForget={() => { put({ place, trials: [] }); lib.setGuide({ step: 2 }) }} />)}

        {step === 3 && (busy ? <Row title="Listening"><Running sw={sw} /></Row>
          : !now?.rt || moved ? <Row title="At your seat">
            <p className="do">{moved ? 'Something was moved: measure again' : 'Measure at your seat once more'}</p>{!moved && <p>The last check did not look at the reverberation yet.</p>}
            <div className="line"><Btn className="go" disabled={!ready || !ok} onClick={() => look(place, 3)}>Measure here</Btn>{!ready && <Btn onClick={() => to(1)}>Microphone</Btn>}</div>
          </Row>
          : <Furniture times={now.rt} of={now.date} before={trials[trials.length - 2]?.rt} stand={{ ...stand, place }} put={(things) => put({ things })} bounce={explain(room, now).flatMap((f) => (f.from ? [f.from.surface] : []))}>
            <div className="line">{next(4, 'Next: measure around the seat')}<Btn disabled={!ready} title="When something has changed in the room" onClick={() => look(place, 3)}>Measure again</Btn></div>
          </Furniture>)}
      </section>
    </>}
  </>)
}

function Result({ room, stand, now, advice, shots, ready, onTry, onAgain, onNext, onForget }: { room: Room; stand: Stand; now: Trial; advice: Advice | null; shots?: Record<string, Parameters<typeof trouble>[0]>; ready: boolean; onTry: (p: Place) => void; onAgain: () => void; onNext: () => void; onForget: () => void }) {
  const { trials } = stand, from = advice?.fit.from ?? 40, small = from >= SMALL, score = (t: Trial) => uneven(t.bass, from)
  const gone = holes(now, from).slice(0, 3), found = explain(room, now).slice(0, 4), cm = now.later * SOUND * 100, best = trials.reduce((m, t) => (score(t) < score(m) - 0.05 ? t : m), now), before = trials[trials.length - 2] as Trial | undefined
  const problems = shots ? [...new Set(Object.values(shots).map((s) => trouble(s)).filter(Boolean))] : [], moves = advice?.moves ?? []
  const level = now.bass.slice(0, 2).flatMap((c) => c.filter((_, i) => BASS[i] >= from)), mid = level.reduce((s, v) => s + v, 0) / level.length
  const marks = found.flatMap((f, i) => (f.from ? [{ x: f.from.at[1] * 100, y: f.from.at[0] * 100, n: i + 1 }] : []))
  const line = (c: number[]) => atAll(c).map((v) => v - mid)
  return (<>
    <Row title="Your seat">
      <div className="beside">
        <div className="draw small"><RoomPlan room={room} place={now.place} marks={marks} /></div>
        <div>
          {problems.map((t) => <p key={t} className="warn">{t}</p>)}
          {!advice ? <p role="status">Calculating…</p> : <>
            {before && !small && <p className="do">{score(now) < score(before) - 0.2 ? `Better: ${score(before).toFixed(1)} → ${score(now).toFixed(1)} dB` : score(now) > score(before) + 0.2 ? `Not better: ${score(before).toFixed(1)} → ${score(now).toFixed(1)} dB` : `About as good as before: ${score(before).toFixed(1)} → ${score(now).toFixed(1)} dB`}</p>}
            <h3>What to change</h3>
            {small ? <p>These loudspeakers play from about {hzText(from)} on, so there is no bass to improve.</p>
              : advice.fit.trust < BELIEVED ? <p>The bass does not fit the room as drawn, so there is no suggestion. Check shape and numbers under Room, or move your seat 20 cm, enter it there and measure again.</p>
                : !moves.length ? <p>{score(now) < EVEN ? 'This is a good place.' : 'Nothing better within reach, but the bass still has holes. Can things move further? Allow it under Room.'}</p>
                  : <ul className="moves">{moves.map((m, i) => <li key={m.what}><span><b>{describe(now.place, m.place)}.</b> <span className="dim">Unevenness {m.before.toFixed(1)} → about {m.after.toFixed(1)} dB</span></span><Btn className={i ? '' : 'go'} onClick={() => onTry(m.place)}>Try this</Btn></li>)}</ul>}
            {best !== now && !small && <p className="line">Try {trials.indexOf(best) + 1} had the most even bass so far. <Btn onClick={() => onTry(best.place)}>Go back there</Btn></p>}
            <div className="line"><Btn className={moves.length ? '' : 'go'} disabled={!ready} onClick={onNext}>Keep this, next: furniture</Btn><Btn disabled={!ready} onClick={onAgain}>Check again</Btn></div>
          </>}
        </div>
      </div>
    </Row>
    <Row title="Left and right">
      <ul className="rules">
        <li className={Math.abs(now.later) > 1e-4 ? 'bad' : 'ok'}>{Math.abs(now.later) > 1e-4 ? `The ${cm > 0 ? 'right' : 'left'} loudspeaker is ${Math.abs(cm).toFixed(0)} cm further away. Move it closer, or the seat to the middle.` : `Equally far away, to within ${Math.max(1, Math.ceil(Math.abs(cm)))} cm`}</li>
        <li className={Math.abs(now.louder) > 1 ? 'bad' : 'ok'}>{Math.abs(now.louder) > 1 ? `The ${now.louder > 0 ? 'right' : 'left'} loudspeaker is ${Math.abs(now.louder).toFixed(1)} dB louder. Check its volume and where it points.` : `Equally loud, to within ${Math.max(0.1, Math.abs(now.louder)).toFixed(1)} dB`}</li>
      </ul>
    </Row>
    {!small && <Row title="Bass">
      <p>{gone.length ? <>Missing: {gone.map((h, i) => <span key={`${h.f} ${h.side}`}>{i ? ', ' : ''}<b>{hzText(h.f)}</b> {h.side ? 'right' : 'left'} ({h.db.toFixed(0)} dB)</span>)}. Only another place brings that back, not an equalizer.</> : 'No deep holes. The room correction can do the rest.'}</p>
      <LevelPlot upTo={250} name="Bass of both loudspeakers at your seat against frequency" note="dB around the average level" range={[from, 250]} lines={[{ name: 'Left', color: COLORS.measured, db: line(now.bass[0]) }, { name: 'Right', color: COLORS.after, db: line(now.bass[1]) }]} />
      <p className="hint">Unevenness: how far the bass strays from its average. Holes count twice as much as peaks, because peaks can be cut.</p>
    </Row>}
    <Row title="Reflections">
      {found.length ? <><ol className="echo">{found.map((f) => { const r = reflection(f); return <li key={`${f.ms} ${f.side}`}><b>{r.who}:</b> {r.what}. {r.from}</li> })}</ol>
        <p className="hint">The numbers are marked in the drawing. In the first 15 ms, reflections should be {-LIMIT} dB below the direct sound (EBU Tech 3276).</p></>
        : <p>No strong reflections.</p>}
    </Row>
    {trials.length > 1 && !small && <Row title="Tried so far">
      <table><thead><tr><th></th><th>Wall</th><th>Apart</th><th>To the ears</th><th>Unevenness</th><th></th></tr></thead>
        <tbody>{trials.map((t, i) => <tr key={t.date}><td>{i + 1}</td><td>{Math.round(gaps(room, t.place).front)} cm</td><td>{t.place.base} cm</td><td>{t.place.seat} cm</td><td>{score(t).toFixed(1)} dB</td><td>{[t === now && 'now', t === best && 'best'].filter(Boolean).join(', ')}</td></tr>)}</tbody></table>
      <div className="line"><ConfirmBtn look="small" label="Forget what was tried" onConfirm={onForget}>Forget these</ConfirmBtn></div>
    </Row>}
  </>)
}
