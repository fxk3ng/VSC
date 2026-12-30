import type React from 'react'
import { memo, useLayoutEffect, useRef, useState } from 'react'
import { TOUCH } from './phone'
import { useBars } from './meters'
import { usePoll } from './usePoll'
import { MidiSpotIn } from './midi'

export type RoutingConfig = {
  master: number
  inputs: { gain: number; phase: boolean }[]
  outputs: { gain: number; phase: boolean }[]
  matrix: boolean[][]        // matrix[in][out]
  numInputs: number
  numOutputs: number
}
export type Meters = { inputs: number[]; outputs: number[]; signals?: number[] }     // signals: one for each loudspeaker
export type Lines = (m: Meters) => { ins?: number[]; outs?: number[]; master?: number[] }      // what the level lines show

const MIN_COL = 56          // min px per column (else scroll horizontally)
const MAX_COL = 130         // a few strips stay together instead of spreading out

// Audio-taper fader: 0 dB at UNITY of the travel, +6 dB in the top segment, the
// lower segment stretching to ~-inf — like a console fader.
const UNITY = 0.75, MAX_DB = 6, MIN_DB = -70
export const MAX_GAIN = Math.pow(10, MAX_DB / 20)   // ~1.995
export const posToDb = (p: number) => (p >= UNITY ? (MAX_DB * (p - UNITY)) / (1 - UNITY) : (MIN_DB * (UNITY - p)) / UNITY)
export const posToGain = (p: number) => (p <= 0.001 ? 0 : Math.pow(10, posToDb(p) / 20))
export const gainToPos = (g: number) => {
  if (g <= 0.0002) return 0
  const db = 20 * Math.log10(g)
  return db >= 0 ? Math.min(1, UNITY + (Math.min(db, MAX_DB) / MAX_DB) * (1 - UNITY))
                 : Math.max(0, UNITY * (1 - db / MIN_DB))
}

export const gainDb = (g: number) => (g <= 0.0001 ? '-∞' : (20 * Math.log10(g)).toFixed(1))
export const dbToGain = (s: string) => {
  const t = s.trim().toLowerCase().replace(',', '.').replace('−', '-')   // "-6,5" is how many countries write it
  if (t === '-inf' || t === '-∞') return 0
  const n = parseFloat(t)
  return isFinite(n) ? Math.max(0, Math.min(MAX_GAIN, Math.pow(10, n / 20))) : NaN
}
// Meters (meters.ts) share the fader's taper, so a level maps to the SAME position the fader
// would sit at for that gain: with a full-scale source, a fader at position p
// fills its meter exactly to p. (A separate linear dB ramp drifted apart from the
// fader — increasingly so at low levels, where it bottomed out at -60 dB while the
// fader still had travel down to -70.)

// Layout in px; the drawing is as wide as its box, or wider and scrolls.
const IN = { top: 60, bot: 240, db: 252, phase: 296, node: 322 }
const OUT = { node: 398, phase: 424, top: 452, bot: 596, db: 608 }
type Area = 'in' | 'out' | 'master'
type Span = { top: number; bot: number }
const COLOR = { in: 'var(--accent)', out: 'var(--accent)', master: '#fff' }
const gainToY = (g: number, f: Span) => f.bot - gainToPos(g) * (f.bot - f.top)

// Level lines. They are moved directly, without React.
const same: Lines = (m) => ({ ins: m.inputs, outs: m.outputs, master: m.outputs })
const Levels = memo(function Levels({ side, ins, outs, master, lines }: { side: 'in' | 'out'; ins: number[]; outs: number[]; master: number | null; lines: Lines }) {
  const root = useRef<SVGGElement>(null)
  const show = useBars(root, (el, key, frac) => {
    const f = key[0] === 'i' ? IN : OUT
    el.setAttribute('y1', (f.bot - frac * (f.bot - f.top)).toFixed(1))
    el.setAttribute('stroke', frac >= gainToPos(1) ? 'var(--clip)' : 'var(--ok)')
  })
  usePoll<Meters>(side === 'in' ? '/api/meters/in' : '/api/meters', 40, true, (m) => {
    const v = lines(m)
    ins.forEach((_, i) => show(`i${i}`, v.ins?.[i] ?? 0))
    if (master === null) return
    outs.forEach((_, o) => show(`o${o}`, v.outs?.[o] ?? 0))
    show('m', Math.max(0, ...(v.master ?? [])))
  })
  const bar = (key: string, x: number, f: Span) => (
    <g key={key}>
      <line x1={x} x2={x} y1={f.top} y2={f.bot} stroke="var(--well)" strokeWidth={7} />
      <line data-m={key} x1={x} x2={x} y1={f.bot} y2={f.bot} stroke="var(--ok)" strokeWidth={7} />
    </g>
  )
  return <g ref={root}>{ins.map((x, i) => bar(`i${i}`, x - 17, IN))}{master !== null && <>{outs.map((x, o) => bar(`o${o}`, x - 17, OUT))}{bar('m', master - 17, OUT)}</>}</g>
})

// names: of the sources and the outputs, if they are not just numbered. strips: false
// if the outputs lead to something else and have no level here. fixed: the wires are
// only shown. solo: a button on
// every source; `now` is the one that plays alone. levels: dB of each wire, a quiet one is
// drawn fainter. roles: what each source carries, to choose above it. speakers: the sources
// are the signals of these loudspeakers.
export default function RoutingView({ config, onChange, side, sourceTitle, destTitle, blocked = [], sources, outputs, lines = same, strips = true, fixed = false, solo, hint, levels, roles, speakers }: {
  config: RoutingConfig; onChange: (c: RoutingConfig) => void; side: 'in' | 'out'; sourceTitle: string; destTitle: string; blocked?: boolean[]
  sources?: [string, string][]; outputs?: [string, string][]; lines?: Lines; strips?: boolean; fixed?: boolean; solo?: { now: number; pick: (i: number) => void }; hint?: string
  speakers?: string[]; levels?: (number | null)[][]; roles?: { now: (string | null)[]; all: readonly (readonly [string, string, string])[]; pick: (i: number, role: string | null) => void }
}) {
  const box = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<{ kind: 'fader'; area: Area; idx: number; from: DOMRect; off: number } | { kind: 'wire'; from: number; start?: { x: number; y: number } } | null>(null)
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null)   // a wire being pulled by mouse
  const [pick, setPick] = useState<{ from: number; to: number } | null>(null)   // or chosen by keyboard
  const [tapped, setTapped] = useState<number | null>(null)                     // by finger: a source, until an output is tapped, too
  const [edit, setEdit] = useState<{ key: string; val: string } | null>(null)
  const [width, setWidth] = useState(1040)
  useLayoutEffect(() => {
    const el = box.current!
    const measure = () => setWidth(el.clientWidth)
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    return () => watch.disconnect()
  }, [])

  const nIn = config.numInputs, nOut = config.numOutputs, head = roles ? 34 : 0, H = head + (strips ? OUT.db + 68 : OUT.node + 68)
  const W = Math.max(width, nIn * MIN_COL, (nOut + 1) * MIN_COL)
  const columns = (n: number) => { const all = n * MIN_COL <= width ? width : W, c = Math.min(all / n, MAX_COL); return Array.from({ length: n }, (_, i) => (all - n * c) / 2 + (i + 0.5) * c) }      // what fits is there without scrolling
  const key = `${W} ${width} ${nIn} ${nOut} ${strips}`
  const cols = useRef({ key: '', ins: [] as number[], outs: [] as number[], master: 0 })
  if (cols.current.key !== key) { const o = columns(nOut + +strips); cols.current = { key, ins: nIn ? columns(nIn) : [], outs: o.slice(0, nOut), master: o[nOut] } }
  const { ins, outs, master } = cols.current
  // The short name is drawn, the long one is for screen readers and the tooltip.
  const [src, dst] = [(i: number) => sources?.[i] ?? [`${i + 1}`, `Source ${i + 1}`], (o: number) => outputs?.[o] ?? (side === 'out' && nOut === 2 ? (o ? ['Right', 'Right'] : ['Left', 'Left']) : [`${o + 1}`, `${o + 1}`])]

  const gainOf = (a: Area, i: number) => (a === 'master' ? config.master : (a === 'in' ? config.inputs : config.outputs)[i]?.gain ?? 1)
  const setGain = (a: Area, i: number, gain: number) => onChange(a === 'master' ? { ...config, master: gain }
    : a === 'in' ? { ...config, inputs: config.inputs.map((v, k) => (k === i ? { ...v, gain } : v)) }
    : { ...config, outputs: config.outputs.map((v, k) => (k === i ? { ...v, gain } : v)) })
  const flip = (a: 'in' | 'out', i: number) => onChange(a === 'in'
    ? { ...config, inputs: config.inputs.map((v, k) => (k === i ? { ...v, phase: !v.phase } : v)) }
    : { ...config, outputs: config.outputs.map((v, k) => (k === i ? { ...v, phase: !v.phase } : v)) })
  const wire = (i: number, o: number, on: boolean) => {
    const matrix = config.matrix.map((r) => r.slice())
    matrix[i][o] = on
    onChange({ ...config, matrix })
  }

  // A fader is moved from where the drawing was when it was grabbed. If something above it goes away
  // meanwhile, such as the setup guide, the fader must not jump.
  const place = () => svg.current!.getBoundingClientRect()
  const at = (e: { clientX: number; clientY: number }, r = place()) => { const z = r.width / W; return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z - head } }   // z: see Zoom.tsx
  const move = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    if (d.kind === 'wire') return setCursor(at(e))
    const p = at(e, d.from), f = d.area === 'in' ? IN : OUT
    setGain(d.area, d.idx, posToGain(Math.max(0, Math.min(1, (f.bot - p.y - d.off) / (f.bot - f.top)))))
  }
  const up = (e: React.PointerEvent) => {
    const d = drag.current
    if (d?.kind === 'wire') {
      const p = at(e), o = outs.findIndex((x) => Math.hypot(p.x - x, p.y - OUT.node) < 26)
      if (o >= 0) wire(d.from, o, true)
      if (d.start) setTapped(o < 0 && tapped !== d.from && Math.hypot(p.x - d.start.x, p.y - d.start.y) < 12 ? d.from : null)
    }
    drag.current = null
    setCursor(null)
  }
  // Only the main button: the menu of the other one must not disconnect anything.
  const pull = (e: React.PointerEvent, from: number) => {
    if (e.button) return false
    drag.current = { kind: 'wire', from, start: e.pointerType === 'touch' ? at(e) : undefined }; setCursor(at(e)); svg.current!.setPointerCapture(e.pointerId)
    return true
  }

  // Keyboard patching: Enter on a source, arrows choose the target, Enter connects
  // or disconnects, Escape ends.
  const nodeKey = (e: React.KeyboardEvent, i: number) => {
    const on = pick?.from === i
    if (e.key === 'Enter' || e.key === ' ') {
      if (on) wire(i, pick.to, !config.matrix[i]?.[pick.to])
      else setPick({ from: i, to: Math.max(0, config.matrix[i]?.indexOf(true) ?? 0) })
    } else if (on && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) setPick({ from: i, to: (pick.to + (e.key === 'ArrowRight' ? 1 : nOut - 1)) % nOut })
    else if (on && e.key === 'Escape') setPick(null)
    else return
    e.preventDefault()
  }
  const faderKey = (e: React.KeyboardEvent, a: Area, i: number) => {
    const g = gainOf(a, i), db = g <= 0.0004 ? MIN_DB : 20 * Math.log10(g), d = e.shiftKey ? 0.1 : 1
    const to = { ArrowUp: db + d, ArrowRight: db + d, ArrowDown: db - d, ArrowLeft: db - d, PageUp: db + 6, PageDown: db - 6, Home: MIN_DB, End: MAX_DB, '0': 0 }[e.key]
    if (to === undefined || e.metaKey || e.ctrlKey) return
    e.preventDefault()
    const v = Math.round(to * 10) / 10
    setGain(a, i, v <= MIN_DB ? 0 : Math.pow(10, Math.min(MAX_DB, v) / 20))
  }

  const path = (x1: number, y1: number, x2: number, y2: number) => { const d = (y2 - y1) / 2; return `M${x1} ${y1}C${x1} ${y1 + d} ${x2} ${y2 - d} ${x2} ${y2}` }
  const midi = (a: Area, i: number) => { const of = side === 'in' ? 'mic' : 'out'; return a === 'master' ? `${of}:master` : a === 'in' && speakers ? `speaker:${speakers[i]}` : `${of}:${a}:${i}` }
  const fader = (x: number, a: Area, i: number, name: string) => {
    const f = a === 'in' ? IN : OUT, g = gainOf(a, i), y = gainToY(g, f), reset = () => setGain(a, i, 1), field = `${a}${i}`
    return (<>
      <line x1={x} x2={x} y1={f.top} y2={f.bot} stroke="var(--well)" strokeWidth={5} />
      <line x1={x} x2={x} y1={y} y2={f.bot} stroke={COLOR[a]} strokeWidth={5} opacity={0.75} />
      <line x1={x - 9} x2={x + 9} y1={gainToY(1, f)} y2={gainToY(1, f)} stroke="var(--dim)" />
      <g tabIndex={0} role="slider" aria-label={`${name} volume`} aria-valuemin={MIN_DB} aria-valuemax={MAX_DB} aria-valuenow={g <= 0.0004 ? MIN_DB : +(20 * Math.log10(g)).toFixed(1)}
        aria-valuetext={g <= 0.0004 ? 'off' : `${gainDb(g)} dB`} style={{ cursor: 'ns-resize' }} onKeyDown={(e) => faderKey(e, a, i)} onDoubleClick={reset}
        onPointerDown={(e) => { if (e.button) return; const from = place(); drag.current = { kind: 'fader', area: a, idx: i, from, off: e.pointerType === 'touch' ? y - at(e, from).y : 0 }; e.currentTarget.setPointerCapture(e.pointerId) }}>
        {TOUCH && <rect className="grip" x={x - 24} y={y - 24} width={48} height={48} />}<rect x={x - 15} y={y - 7} width={30} height={14} rx={3} fill="#dfe1e3" /><line x1={x - 15} x2={x + 15} y1={y} y2={y} stroke="#33363a" strokeWidth={2} />
      </g>
      <MidiSpotIn x={x} top={f.top} bot={f.bot} target={midi(a, i)} label={side === 'in' ? `Microphone: ${name}` : name} />
      <foreignObject x={x - 27} y={f.db} width={54} height={28}>
        <input className="field" aria-label={`${name} volume in dB`} value={edit?.key === field ? edit.val : gainDb(g)} style={{ width: 54, height: 26, padding: 0, textAlign: 'center', fontSize: 14 }}
          onFocus={(e) => { setEdit({ key: field, val: gainDb(g) }); e.currentTarget.select() }} onChange={(e) => setEdit({ key: field, val: e.target.value })}
          onBlur={() => { const v = edit?.key === field ? dbToGain(edit.val) : NaN; if (!isNaN(v) && gainDb(v) !== gainDb(g)) setGain(a, i, v); setEdit(null) }}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { setEdit({ key: field, val: gainDb(g) }); setEdit(null) } }} />
      </foreignObject>
    </>)
  }
  const key_ = (x: number, y: number, on: boolean, [sign, color, ink]: string[], name: string, press: () => void) => (
    <g tabIndex={0} role="switch" aria-checked={on} aria-label={name} style={{ cursor: 'pointer' }} onClick={press}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); press() } }}>
      <title>{name}</title>
      <rect x={x - 12} y={y - 11} width={24} height={22} rx={3} fill={on ? color : 'var(--raised)'} stroke={on ? color : 'var(--line)'} />
      <text x={x} y={y + 5} textAnchor="middle" style={{ fill: on ? ink : 'var(--dim)' }}>{sign}</text>
    </g>
  )
  const phase = (x: number, y: number, on: boolean, name: string, flipIt: () => void) => key_(x, y, on, ['Ø', 'var(--warn)', '#1f1500'], `${name} phase inverted`, flipIt)

  return (<>
    <div className="routing" ref={box}>
      <svg ref={svg} width={W} height={H} onPointerMove={move} onPointerUp={up} onPointerCancel={up} role="group" aria-label="Routing">
        <text x={14} y={24} style={{ fill: 'var(--text)', fontSize: 16, fontWeight: 600 }}>{sourceTitle}</text>
        {roles && ins.map((x, i) => <foreignObject key={i} x={x - 27} y={36} width={54} height={30}>
          <select className="field role" value={roles.now[i] ?? ''} aria-label={`Channel ${i + 1} carries`} title={roles.all.find(([r]) => r === roles.now[i])?.[2] ?? 'Nothing'} onChange={(e) => roles.pick(i, e.target.value || null)}>
            <option value="">–</option>{roles.all.map(([r, short]) => <option key={r} value={r}>{short}</option>)}</select></foreignObject>)}
        <text x={14} y={H - 14} style={{ fill: 'var(--text)', fontSize: 16, fontWeight: 600 }}>{destTitle}</text>
        <g transform={head ? `translate(0 ${head})` : undefined}>
        <Levels side={side} ins={ins} outs={outs} master={strips ? master : null} lines={lines} />
        {ins.flatMap((x1, i) => outs.map((x2, o) => config.matrix[i]?.[o] && (
          <path key={`${i}-${o}`} data-wire={`${i}-${o}`} d={path(x1, IN.node, x2, OUT.node)} fill="none" stroke={blocked[o] ? 'var(--dim)' : 'var(--accent)'} strokeDasharray={blocked[o] ? '3 7' : undefined} strokeWidth={2.6} opacity={levels?.[i]?.[o] == null ? undefined : Math.max(0.25, Math.min(1, Math.pow(10, levels[i][o]! / 20)))} style={{ cursor: fixed ? undefined : 'grab' }}
            onPointerDown={fixed ? undefined : (e) => { if (pull(e, i)) wire(i, o, false) }}>{levels?.[i]?.[o] != null && <title>{`${src(i)[1]} to ${dst(o)[1]}: ${levels[i][o]!.toFixed(1)} dB`}</title>}</path>)))}
        {drag.current?.kind === 'wire' && cursor && <path d={path(ins[drag.current.from], IN.node, cursor.x, cursor.y)} fill="none" stroke="#fff" strokeWidth={2.6} strokeDasharray="6 4" />}
        {pick && <path d={path(ins[pick.from], IN.node, outs[pick.to], OUT.node)} fill="none" stroke="#fff" strokeWidth={2.6} strokeDasharray="6 4" pointerEvents="none" />}
        {ins.map((x, i) => (
          <g key={i}>
            <text x={x} y={48} textAnchor="middle">{src(i)[0]}{sources && <title>{src(i)[1]}</title>}</text>
            {fader(x, 'in', i, src(i)[1])}
            {phase(solo ? x - 14 : x, IN.phase, config.inputs[i]?.phase ?? false, src(i)[1], () => flip('in', i))}
            {solo && key_(x + 14, IN.phase, solo.now === i, ['S', 'var(--accent)', 'var(--on-accent)'], `${src(i)[1]} solo`, () => solo.pick(i))}
            {TOUCH && !fixed && <circle className="grip" cx={x} cy={IN.node} r={24} onPointerDown={(e) => pull(e, i)} />}
            {fixed ? <circle cx={x} cy={IN.node} r={8} fill={config.matrix[i]?.some(Boolean) ? 'var(--accent)' : 'var(--line)'} stroke="var(--bg)" strokeWidth={2} /> : <circle cx={x} cy={IN.node} r={8} tabIndex={0} role="button" aria-label={sources ? `Connect ${src(i)[1]}` : `Connect source ${i + 1}`} aria-expanded={pick?.from === i}
              fill={config.matrix[i]?.some(Boolean) ? 'var(--accent)' : 'var(--line)'} stroke={tapped === i ? '#fff' : 'var(--bg)'} strokeWidth={2} style={{ cursor: 'crosshair' }}
              onPointerDown={(e) => pull(e, i)} onKeyDown={(e) => nodeKey(e, i)} onBlur={() => setPick(null)} />}
          </g>
        ))}
        {outs.map((x, o) => (
          <g key={o}>
            {tapped !== null && !fixed && <circle className="grip" cx={x} cy={OUT.node} r={26} role="button" aria-label={`${config.matrix[tapped]?.[o] ? 'Disconnect from' : 'Connect to'} ${dst(o)[1]}`} onClick={() => { wire(tapped, o, !config.matrix[tapped]?.[o]); setTapped(null) }} />}
            <circle cx={x} cy={OUT.node} pointerEvents={tapped !== null ? 'none' : undefined} r={pick?.to === o || tapped !== null ? 11 : 8} fill={blocked[o] ? 'var(--warn)' : config.matrix.some((r) => r[o]) ? 'var(--accent)' : 'var(--line)'} stroke={pick?.to === o || tapped !== null ? '#fff' : 'var(--bg)'} strokeWidth={2} />
            {strips && phase(x, OUT.phase, config.outputs[o]?.phase ?? false, `Output ${dst(o)[1]}`, () => flip('out', o))}
            {strips && fader(x, 'out', o, `Output ${dst(o)[1]}`)}
            <text x={strips ? x + 16 : x} y={OUT.phase + 5} textAnchor={strips ? undefined : 'middle'}>{dst(o)[0]}{outputs && <title>{dst(o)[1]}</title>}</text>
          </g>
        ))}
        {strips && <text x={master} y={OUT.phase + 5} textAnchor="middle" style={{ fill: 'var(--text)', fontWeight: 600 }}>Master</text>}
        {strips && fader(master, 'master', 0, 'Master')}
        </g>
      </svg>
    </div>
    <p className="hint">{!fixed && (TOUCH ? 'Tap an upper dot, then a lower one, to connect or disconnect them. ' : 'Pull a line from an upper dot to a lower one to connect them. Pull a line away to disconnect it. ')}{!TOUCH && 'Double-click a fader for 0 dB. '}Ø inverts the phase.{solo && ' S plays one alone.'}{hint && ` ${hint}`}</p>
    <p className="sr" role="status">{pick ? `${src(pick.from)[1]} to ${dst(pick.to)[1]}: ${config.matrix[pick.from]?.[pick.to] ? 'connected' : 'not connected'}. Arrows choose, Enter changes, Escape ends.` : ''}</p>
  </>)
}
