import type React from 'react'
import { useEffect, useState } from 'react'
import { hzText } from './EqPlot'
import type { Stand } from './library'
import type { Shot } from './measure'
import { COLORS, TimePlot } from './MeasurePlots'
import { roughly, type Surface } from './placement'
import { Amounts, BANDS, middle, MOST, most, propose, reverb, SHORT, spotsOf, THINGS, Times, verdict, volume, withThings } from './reverb'
import RoomPlan from './RoomPlan'
import { fits } from './roomShape'
import { Btn } from './ui'

// How long the room goes on sounding, and furniture to try out: more or less of it, and
// curve and drawing follow. All calculations are in reverb.ts.

// Takes up to a second for many positions, so it waits until the page is drawn.
export function useReverb(shots: Shot[] | null): Times | null {
  const [a, set] = useState<{ of: Shot[]; is: Times } | null>(null)
  useEffect(() => { if (!shots || a?.of === shots) return; const t = window.setTimeout(() => set({ of: shots, is: reverb(shots) }), 60); return () => window.clearTimeout(t) }, [shots])
  return a && a.of === shots ? a.is : null
}

const s = (v: number) => `${v.toFixed(2)} s`
const BOUNCE: Record<Surface, string> = { floor: 'from the floor', left: 'from the side walls', right: 'from the side walls', front: 'from behind the loudspeakers', back: 'from behind you', ceiling: 'from the ceiling', desk: 'from the desk' }
const SAYS = {
  long: ['too long for listening', 'Voices and details blur.'],
  booms: ['good, but the bass lasts too long', ''],
  dry: ['very short', 'The room sounds dry. Rather take away a rug or a curtain than add anything.'],
  good: ['good for listening', 'Nothing is missing. You can still try out what a piece would change.'],
  unknown: ['', 'The room was too noisy or the sweep too quiet for this. Measure again, a little louder.'],
} as const

// of: which measurement this is. before: the one before it. bounce: what reflects too much at the seat.
export default function Furniture({ times, of, before, stand, put, bounce = [], children }: { times: Times; of: string; before?: Times; stand: Stand; put: (things: Stand['things']) => void; bounce?: Surface[]; children?: React.ReactNode }) {
  const { room } = stand, idea = propose(times, room, bounce), own = stand.things?.of === of ? stand.things.a : null, a: Amounts = own ?? idea
  const place = stand.place && fits(room, stand.place) ? stand.place : roughly(room), m = middle(times), what = verdict(times), then = withThings(times, room, a), any = THINGS.some((q) => a[q.kind])
  const same = THINGS.every((q) => (a[q.kind] ?? 0) === (idea[q.kind] ?? 0)), spots = spotsOf(room, place, a), n = (k: string) => THINGS.findIndex((q) => q.kind === k) + 1, all = (x: Amounts) => put({ of, a: x })
  if (what === 'unknown') return <><div><h2>Reverberation</h2><div><p>{SAYS.unknown[1]}</p>{children}</div></div></>
  const row = (name: string, t: Times) => <tr><th scope="row">{name}</th>{t.map((v, i) => <td key={i}>{v ? v.toFixed(2) : '–'}</td>)}</tr>
  return (<>
    <div><h2>Reverberation</h2><div>
      <p className="do">{s(m)}: {SAYS[what][0]}</p>
      <p>{what === 'booms' ? `${s(times[0])} at 125 Hz. Rugs and curtains do not help there: they only take the treble.` : SAYS[what][1]}</p>
      <p className="hint">Until the sound has fallen by 60 dB. 0.2 to 0.4 s are good for listening (EBU Tech 3276), living rooms have about 0.4 s.{!times[0] && ' The bass could not be measured.'}</p>
    </div></div>
    <div><h2>Furniture</h2><div>
      <div className="beside">
        <div className="draw small">
          <TimePlot bands={BANDS} least={SHORT} most={MOST} lines={[...(before && middle(before) ? [{ name: 'Before', color: '#a3a8ae', dashed: true, at: before }] : []), { name: 'Measured', color: COLORS.measured, at: times }, ...(any ? [{ name: 'With these', color: COLORS.after, at: then }] : [])]} />
          <RoomPlan room={room} place={place} furniture={spots} marks={spots.map((q) => ({ x: q.at?.[0] ?? q.x, y: q.at?.[1] ?? q.y, n: n(q.kind) }))} />
        </div>
        <div>
          <p className="do" role="status">{any ? `${s(m)} → about ${s(middle(then))}` : 'What would change it'}</p>
          <ol className="things">{THINGS.map((q) => {
            const v = a[q.kind] ?? 0, top = most(q, room), set = (x: number) => all({ ...a, [q.kind]: Math.max(0, Math.min(top, x)) }), also = q.against.find((x) => bounce.includes(x))
            return <li key={q.kind} className={v ? 'in' : ''}><span><b>{q.name}</b><span className="dim">{q.where}.{also && ` Also against the reflection ${BOUNCE[also]}.`}</span></span>
              <span className="step"><Btn aria-label={`Less: ${q.name}`} disabled={!v} onClick={() => set(v - q.step)}>−</Btn><b>{v} m²</b><Btn aria-label={`More: ${q.name}`} disabled={v >= top} onClick={() => set(v + q.step)}>+</Btn></span></li>
          })}</ol>
          <div className="line"><Btn disabled={same} onClick={() => put(undefined)}>Use the proposal</Btn><Btn disabled={!any} onClick={() => all({})}>Clear</Btn></div>
          <p className="hint">In addition to what is there now, in a room of {Math.round(volume(room))} m³. An estimate: spread things over floor and walls, then measure again.</p>
          {children}
        </div>
      </div>
    </div></div>
    <div><h2>In numbers</h2><div>
      <table className="numbers"><thead><tr><th scope="col">Seconds at</th>{BANDS.map((f) => <th key={f} scope="col">{hzText(f)}</th>)}</tr></thead><tbody>{row('Measured', times)}{any && row('With these', then)}</tbody></table>
    </div></div>
  </>)
}
