import { useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { Place, Room } from './placement'
import type { Spot } from './reverb'
import { cornersOf, fits, gaps, LIMITS, Moved, pushed, resized, Wall, walls } from './roomShape'

// The room from above, to scale, the wall behind the loudspeakers at the top. With `edit` every
// measure is a field in the drawing, and walls, loudspeakers and seat can be dragged.
// ghost: the same things in another place, dashed. marks: where sound bounces, in cm. furniture: what is being tried out.
export type Edit = { room: (x: Moved, from: { room: Room; place: Place }) => void; place: (p: Place) => void; begin: () => void }

// Nothing changes while typing: "52" on the way to "520" would be another room.
export function Cm({ value, label, min, max, onSet, x, y }: { value: number; label: string; min: number; max: number; onSet?: (v: number) => void; x: number; y: number }) {
  const [text, setText] = useState<string | null>(null), drop = useRef(false), style = { left: x, top: y }
  if (!onSet) return <span className="cm" style={style} title={label}>{Math.round(value)}</span>
  return <input type="number" className="field cm" style={style} aria-label={`${label} in cm`} title={`${label}, in cm`} min={min} max={max} step={1} value={text ?? `${Math.round(value)}`}
    onFocus={(e) => e.currentTarget.select()} onChange={(e) => setText(e.target.value)}
    onBlur={() => { const v = Math.round(parseFloat(text ?? '')); if (!drop.current && Number.isFinite(v) && v !== Math.round(value)) onSet(Math.max(min, Math.min(max, v))); drop.current = false; setText(null) }}
    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { drop.current = true; e.currentTarget.blur() } }} />
}
const Dim = ({ d }: { d: string }) => <path d={d} stroke="#a3a8ae" markerStart="url(#end)" markerEnd="url(#end)" />
const Ends = () => <defs><marker id="end" viewBox="-3 -3 6 6" markerWidth="6" markerHeight="6"><circle r="2" fill="#a3a8ae" /></marker></defs>

type Chip = { key: string; label: string; value: number; min: number; max: number; set?: (v: number) => void; at: [number, number][] }
const W = 54, H = 26
// Each number where it does not cover another one, if there is such a place.
function spread(chips: Chip[], right: number, bottom: number) {
  const put: [number, number][] = []
  return chips.map((c) => {
    const cover = ([x, y]: [number, number]) => put.reduce((s, [u, v]) => s + Math.max(0, W + 2 - Math.abs(x - u)) * Math.max(0, H + 2 - Math.abs(y - v)), 0) + 40 * (Math.max(0, W / 2 - x) + Math.max(0, x + W / 2 - right) + Math.max(0, H / 2 - y) + Math.max(0, y + H / 2 - bottom))
    const best = c.at.reduce((m, p) => (cover(p) < cover(m) - 1 ? p : m)); put.push(best)
    return { ...c, x: best[0], y: best[1] }
  })
}
const names = (w: Wall, rect: boolean) => (rect ? (w.across ? 'Width' : 'Length') : `Wall ${w.i + 1}`)

export default function RoomPlan({ room, place, ghost, marks = [], furniture = [], edit, name = 'The room from above' }: { room: Room; place: Place; ghost?: Place | null; marks?: { x: number; y: number; n: number }[]; furniture?: Spot[]; edit?: Edit; name?: string }) {
  const box = useRef<HTMLDivElement>(null), svg = useRef<SVGSVGElement>(null), [wide, setWide] = useState(edit ? 560 : 340)
  useLayoutEffect(() => { const el = box.current!, look = () => setWide(Math.max(260, el.clientWidth)); look(); const o = new ResizeObserver(look); o.observe(el); return () => o.disconnect() }, [])
  // The scale is kept while something is dragged, so nothing else moves.
  type Hold = { k: number; room: Room; place: Place; x: number; y: number; dx: number; dy: number; what: number | 'left' | 'right' | 'seat' }
  const [hold, setHold] = useState<Hold | null>(null)
  const pad = edit ? [60, 34] : [10, 10], fit = Math.min((wide - 2 * pad[0]) / room.width, (edit ? 460 : 340) / room.length), k = hold?.k ?? fit
  const size = hold?.room ?? room, w = size.width * k + 2 * pad[0], h = size.length * k + 2 * pad[1]
  const X = (v: number) => pad[0] + (v - (hold?.dx ?? 0)) * k, Y = (v: number) => pad[1] + (v - (hold?.dy ?? 0)) * k
  const c = cornersOf(room), g = gaps(room, place), mid = place.left + place.base / 2, right = place.left + place.base, ear = place.wall + place.seat, ok = fits(room, place)
  const face = Math.max(12, 20 * k), deep = Math.max(10, room.depth * k), head = Math.max(8, 9 * k)

  const latest = useRef({ room, place, k, w, edit }); latest.current = { room, place, k, w, edit }
  const at = (e: React.PointerEvent) => { const r = svg.current!.getBoundingClientRect(), z = r.width / latest.current.w; return [(e.clientX - r.left) / z, (e.clientY - r.top) / z] }       // z: see Zoom.tsx
  const grab = (what: Hold['what']) => !edit ? {} : {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button) return
      flushSync(() => (document.activeElement as HTMLElement | null)?.blur?.())                     // a number that was typed, but not yet confirmed, counts first
      const [x, y] = at(e), { room, place, k } = latest.current
      latest.current.edit!.begin(); e.currentTarget.setPointerCapture(e.pointerId); setHold({ k, room, place, x, y, dx: 0, dy: 0, what })
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (!hold) return
      const [x, y] = at(e), five = (v: number) => Math.round(v / 5) * 5, dx = (x - hold.x) / hold.k, dy = (y - hold.y) / hold.k, p = hold.place
      if (typeof hold.what === 'number') {
        const wl = walls(hold.room)[hold.what], from = wl.across ? wl.a[1] : wl.a[0], m = pushed(hold.room, hold.what, five(from + (wl.across ? dy : dx)) - from)
        setHold({ ...hold, dx: m.dx, dy: m.dy }); return edit.room(m, hold)
      }
      const c0 = p.left + p.base / 2
      let q: Place
      if (hold.what === 'seat') {
        const seat = Math.max(30, five(p.seat + dy))
        q = { ...p, seat, left: p.left + five(dx) }
        const s = gaps(hold.room, q), off = (s.right - s.left) / 2; if (Math.abs(off) <= 6) q.left = Math.round(q.left + off)         // it catches in the middle
      } else {
        const base = Math.max(40, Math.round((p.base + (hold.what === 'right' ? 2 : -2) * dx) / 10) * 10), wall = five(p.wall + dy)
        q = { ...p, base, left: Math.round(c0 - base / 2), wall, seat: Math.max(30, p.wall + p.seat - wall) }
      }
      if (fits(hold.room, q)) edit.place(q)
    },
    onPointerUp: () => setHold(null), onPointerCancel: () => setHold(null), className: 'grab',
  }

  const things = (p: Place, dashed: boolean) => {
    const m = p.left + p.base / 2, e = p.wall + p.seat, turn = Math.atan2(p.base / 2, p.seat) * 180 / Math.PI
    const look = dashed ? { fill: 'none', stroke: '#a3a8ae', strokeDasharray: '4 3' } : { fill: '#3a3e43', stroke: '#eceded' }
    return (<g strokeWidth={1.5}>
      <path d={`M${X(m)} ${Y(e)}L${X(p.left)} ${Y(p.wall)}M${X(m)} ${Y(e)}L${X(p.left + p.base)} ${Y(p.wall)}`} fill="none" stroke="#3a3e43" strokeDasharray={dashed ? '2 4' : undefined} />
      {([['left', p.left, -turn], ['right', p.left + p.base, turn]] as const).map(([side, x, a]) => <g key={side} transform={`translate(${X(x)} ${Y(p.wall)}) rotate(${a})`} {...(dashed ? {} : grab(side))}>
        {!dashed && edit && <rect x={-Math.max(face, 34) / 2} y={-deep - 8} width={Math.max(face, 34)} height={deep + 18} fill="transparent" />}
        <rect x={-face / 2} y={-deep} width={face} height={deep} rx={2} {...look} />{!dashed && <path d={`M${-face / 2 + 2} 0H${face / 2 - 2}`} stroke="#eceded" strokeWidth={3} />}</g>)}
      <g {...(dashed ? {} : grab('seat'))}>{!dashed && edit && <circle cx={X(m)} cy={Y(e)} r={20} fill="transparent" />}<circle cx={X(m)} cy={Y(e)} r={head} {...look} /><path d={`M${X(m) - 4} ${Y(e) - head}l4 -5l4 5`} {...look} /></g>
    </g>)
  }

  const chips: Chip[] = [], beside = X(place.left) + face / 2 + 9, setP = (x: Partial<Place>) => {
    // Too much stops at the wall.
    const to = { ...place, ...x }, part = (t: number) => Object.fromEntries(Object.entries(to).map(([key, v]) => { const was = place[key as keyof Place]; return [key, t === 1 ? v : Math.round(was + t * (v - was))] })) as Place
    for (let t = 1; t > 0; t -= 0.01) if (fits(room, part(t))) { edit!.begin(); return edit!.place(part(t)) }
  }
  if (ok) {
    const topY = Y(place.wall - g.front), off = edit ? W / 2 + 4 : 20, inX = Math.min(beside + off, X(mid) + 20), low = (gap: number) => gap * k < (edit ? 96 : 60)          // too narrow for a number: below the loudspeaker
    chips.push(
      { key: 'front', label: 'Wall to front of the loudspeakers', value: g.front, min: 5, max: 1000, set: (v) => setP({ wall: place.wall - g.front + v, seat: Math.max(30, place.seat) }), at: [[inX, (topY + Y(place.wall)) / 2]] },
      { key: 'base', label: 'Between the loudspeakers', value: place.base, min: 40, max: 800, set: (base) => setP({ base, left: Math.round(mid - base / 2) }), at: [[X(mid), Y(place.wall) + 16]] },
      { key: 'seat', label: 'Loudspeakers to your ears', value: place.seat, min: 30, max: 1200, set: (seat) => setP({ seat }), at: [0.62, 0.75, 0.5].map((f) => [X(mid), Y(place.wall + f * place.seat)]) },
      { key: 'left', label: 'Left wall to left loudspeaker', value: g.left, min: 5, max: 1000, set: (v) => setP({ left: Math.round(place.left - g.left + v) }), at: [[Math.max(X(place.left - g.left / 2) - face / 4, X(place.left - g.left) + W / 2 + 2), low(g.left) ? Y(place.wall) + 20 : Y(place.wall) - deep / 2]] },
    )
    if (edit) chips.push(
      { key: 'right', label: 'Right loudspeaker to right wall', value: g.right, min: 0, max: 0, at: [[X(right + g.right / 2) + face / 4, low(g.right) ? Y(place.wall) + 20 : Y(place.wall) - deep / 2]] },
      { key: 'back', label: 'Your ears to the wall behind you', value: g.back, min: 0, max: 0, at: [[X(mid), Y(ear + g.back * 0.55)]] },
    )
  }
  if (edit) for (const wl of walls(room)) {
    const rect = !room.corners.length
    if (!wl.straight || (rect && wl.i !== 1 && wl.i !== 2)) continue
    const x = (X(wl.a[0]) + X(wl.b[0])) / 2, y = (Y(wl.a[1]) + Y(wl.b[1])) / 2, out = wl.across ? (wl.b[0] > wl.a[0] ? -1 : 1) : wl.b[1] > wl.a[1] ? 1 : -1, far = wl.across ? H / 2 + 4 : W / 2 + 4
    const move = (o: number, a: number): [number, number] => (wl.across ? [x + a, y + o * far] : [x + o * far, y + a])
    chips.push({ key: `wall${wl.i}`, label: names(wl, rect), value: wl.size, min: LIMITS.wall, max: LIMITS.room, set: (v) => { edit.begin(); edit.room(resized(room, wl.i, v), { room, place }) }, at: [move(out, 0), move(out, 30), move(out, -30), move(0, 0), move(-out, 0), move(-out, 30), move(-out, -30)] })
  }
  const line = c.map(([x, y], i) => `${i ? 'L' : 'M'}${X(x)} ${Y(y)}`).join('') + 'Z', y0 = Y(place.wall) - deep / 2
  return (
    <div className={`plan${edit ? ' edit' : ''}`} ref={box}>
      <div style={{ position: 'relative', width: w, height: h }}>
        <svg ref={svg} width={w} height={h} role="img" aria-label={`${name}: ${Math.round(room.length)} by ${Math.round(room.width)} cm. Loudspeakers ${Math.round(g.front)} cm from the wall, ${Math.round(place.base)} cm apart, seat ${Math.round(place.seat)} cm from them.${ghost ? ' Another place is dashed.' : ''}`}>
          <Ends />
          <path d={line} fill="#0c0d0e" stroke="#7d838a" strokeWidth={4} strokeLinejoin="round" />
          {edit && walls(room).filter((x) => x.straight).map((x) => <path key={x.i} d={`M${X(x.a[0])} ${Y(x.a[1])}L${X(x.b[0])} ${Y(x.b[1])}`} {...grab(x.i)} className={`grab wall ${x.across ? 'ns' : 'ew'}`} stroke="transparent" strokeWidth={18} />)}
          {room.desk && ok && <rect x={X(place.left - Math.min(25, g.left - 2))} y={Y(place.wall - Math.min(room.depth + 5, g.front - 2))} width={(place.base + 2 * Math.min(25, g.left - 2, g.right - 2)) * k} height={Math.max(40, Math.min(80 + 5, place.seat - 10 + room.depth)) * k} rx={3} fill="#1b1d20" stroke="#3a3e43" pointerEvents="none" />}
          {furniture.map((q, i) => <rect key={i} x={X(q.x - q.w / 2)} y={Y(q.y - q.h / 2)} width={q.w * k} height={q.h * k} rx={q.kind === 'sofa' ? 6 : 2} fill={q.kind === 'rug' ? '#24272a' : '#5d4a1c'} stroke="#ffc53d" strokeWidth={1.5} strokeDasharray={q.kind === 'curtain' ? '5 3' : undefined} />)}
          {ghost && things(ghost, true)}{things(place, false)}
          {ok && <g pointerEvents="none">
            <Dim d={`M${beside} ${Y(place.wall - g.front) + 3}V${Y(place.wall)}`} /><path d={`M${beside - 5} ${Y(place.wall)}h10`} stroke="#a3a8ae" />
            <Dim d={`M${X(place.left) + 2} ${Y(place.wall) + 16}H${X(right) - 2}`} /><Dim d={`M${X(mid)} ${Y(place.wall) + 16}V${Y(ear) - head - 6}`} />
            <Dim d={`M${X(place.left - g.left) + 3} ${y0}H${X(place.left) - face / 2 - 3}`} />
            {edit && <><Dim d={`M${X(right) + face / 2 + 3} ${y0}H${X(right + g.right) - 3}`} /><Dim d={`M${X(mid)} ${Y(ear) + head + 3}V${Y(ear + g.back) - 3}`} /></>}
          </g>}
          {marks.map((m) => <g key={m.n}><circle cx={X(m.x)} cy={Y(m.y)} r={9} fill="#ffc53d" /><text x={X(m.x)} y={Y(m.y) + 5} textAnchor="middle">{m.n}</text></g>)}
        </svg>
        {spread(chips, w, h).map((x) => <Cm key={x.key} value={x.value} label={x.label} min={x.min} max={x.max} onSet={edit && x.set} x={x.x} y={x.y} />)}
      </div>
    </div>
  )
}

// The three heights, from the side.
export function SidePlan({ room, place, onRoom, onPlace }: { room: Room; place: Place; onRoom: (x: Partial<Room>) => void; onPlace: (x: Partial<Place>) => void }) {
  const w = 300, top = 8, k = 124 / Math.max(room.height, 1), floor = top + 124, Y = (v: number) => floor - Math.min(v, room.height) * k, box = Math.max(16, 30 * k)
  return (
    <div className="side" style={{ width: w, height: floor + 26 }}>
      <svg width={w} height={floor + 26} role="img" aria-label="The heights, from the side">
        <Ends /><path d={`M4 ${top}H${w - 4}M4 ${floor}H${w - 4}`} stroke="#7d838a" strokeWidth={4} strokeLinecap="round" />
        <g fill="#3a3e43" stroke="#eceded" strokeWidth={1.5}><path d={`M128 ${floor - 2}V${Y(place.high) + box / 2}`} /><rect x={120} y={Y(place.high) - box / 2} width={16} height={box} rx={2} /><circle cx={238} cy={Y(place.ear)} r={9} /><path d={`M229 ${Y(place.ear) - 3}l-5 3l5 3`} /></g>
        <Dim d={`M36 ${top + 4}V${floor - 4}`} /><Dim d={`M156 ${Y(place.high)}V${floor - 4}`} /><Dim d={`M264 ${Y(place.ear)}V${floor - 4}`} />
        {[['Ceiling', 36], ['Loudspeakers', 146], ['Ears', 252]].map(([t, x]) => <text key={t} x={x} y={floor + 20} textAnchor="middle">{t}</text>)}
      </svg>
      <Cm label="Height of the room" value={room.height} min={180} max={600} onSet={(height) => onRoom({ height })} x={36} y={top + 62} />
      <Cm label="Height of the loudspeakers" value={place.high} min={5} max={room.height - 5} onSet={(high) => onPlace({ high })} x={170} y={(Y(place.high) + floor) / 2} />
      <Cm label="Height of your ears" value={place.ear} min={40} max={Math.min(250, room.height - 5)} onSet={(ear) => onPlace({ ear })} x={264} y={(Y(place.ear) + floor) / 2} />
    </div>
  )
}
