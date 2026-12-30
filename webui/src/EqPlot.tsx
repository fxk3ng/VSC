import type React from 'react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Band, HAS_GAIN, TYPE_LABEL, responseDb } from './dsp'
import { TOUCH } from './phone'
import { usePoll } from './usePoll'

const F_MIN = 20, F_MAX = 20000
const TICKS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
const hz = (f: number) => (f >= 1000 ? `${f / 1000}k` : `${f}`)
export const hzText = (f: number) => (f >= 1000 ? `${+(f / 1000).toFixed(2)} kHz` : `${Math.round(f)} Hz`)
export const dbText = (g: number) => `${g > 0 ? '+' : g < 0 ? '−' : ''}${Math.abs(g).toFixed(1)}`
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

// Geometry of the plot in real pixels.
function geometry(w: number, h: number, range: number) {
  const x0 = 46, x1 = w - 18, y0 = 14, y1 = h - 28
  const span = Math.log(F_MAX / F_MIN)
  return {
    w, h, x0, x1, y0, y1, range,
    x: (f: number) => x0 + (Math.log(f / F_MIN) / span) * (x1 - x0),
    f: (x: number) => F_MIN * Math.exp(((x - x0) / (x1 - x0)) * span),
    y: (db: number) => y0 + ((range - clamp(db, -range, range)) / (2 * range)) * (y1 - y0),
    curve: (db: number) => y0 + ((range - clamp(db, -96, 96)) / (2 * range)) * (y1 - y0),   // cut off by the clip path
    db: (y: number) => range - ((y - y0) / (y1 - y0)) * 2 * range,
  }
}
type Geo = ReturnType<typeof geometry>

const line = (xs: number[], ys: number[], show?: boolean[]) => xs.map((x, i) => (show && !show[i] ? '' :
  `${i && (!show || show[i - 1]) ? 'L' : 'M'}${x.toFixed(1)} ${ys[i].toFixed(1)}`)).join('')

// ---- live signal -----------------------------------------------------------
// Own dBFS scale, independent of the EQ gain axis. Drawn straight into the SVG,
// so 24 updates a second do not involve React at all.
const SPEC_MIN = -100, SPEC_MAX = 0
const OCTAVES = [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
const SEG = 24, PEAK_FALL = 0.02
export const CURVES = { mono: '#ffc53d', L: '#54d17a', R: '#ff8f85', processed: '#54d17a' } as const
export type Curve = keyof typeof CURVES
type Spectra = { in?: number[]; outMono?: number[]; outL?: number[]; outR?: number[]; proc?: number[] }

const Signal = memo(function Signal({ g, side, mode, curves }: { g: Geo; side: 'in' | 'out'; mode: 'wave' | 'bars'; curves: readonly Curve[] }) {
  const root = useRef<SVGGElement>(null)
  const peaks = useRef(OCTAVES.map(() => 0))
  const frac = (db: number) => clamp((db - SPEC_MIN) / (SPEC_MAX - SPEC_MIN), 0, 1)
  usePoll<Spectra>(side === 'in' ? '/api/spectrum/in' : '/api/spectrum', side === 'in' ? 60 : 42, true, (d) => {
    const set = (name: string, path: string) => root.current?.querySelector(`[data-p='${name}']`)?.setAttribute('d', path)
    const curve = (spec: number[]) => spec.map((v, i) =>
      `${i ? 'L' : 'M'}${(g.x0 + (i / (spec.length - 1)) * (g.x1 - g.x0)).toFixed(1)} ${(g.y1 - frac(v) * (g.y1 - g.y0)).toFixed(1)}`).join('')
    const spec = d.in ?? []
    if (mode === 'wave') set('in', spec.length > 1 ? `${curve(spec)}L${g.x1} ${g.y1}L${g.x0} ${g.y1}Z` : '')
    else {
      const parts = { low: '', mid: '', high: '', peak: '' }
      const n = spec.length, sh = (g.y1 - g.y0) / SEG, w = ((g.x1 - g.x0) / OCTAVES.length) * 0.62
      const at = (f: number) => clamp(Math.round(((n - 1) * Math.log(f / F_MIN)) / Math.log(F_MAX / F_MIN)), 0, n - 1)
      if (n > 1) OCTAVES.forEach((c, i) => {
        let m = SPEC_MIN
        for (let k = at(c / Math.SQRT2); k <= at(c * Math.SQRT2); k++) m = Math.max(m, spec[k])
        const v = frac(m), pk = (peaks.current[i] = Math.max(v, peaks.current[i] - PEAK_FALL))
        const seg = (s: number) => `M${(g.x(c) - w / 2).toFixed(1)} ${(g.y1 - (s + 1) * sh + 1).toFixed(1)}h${w.toFixed(1)}v${(sh - 2).toFixed(1)}h${(-w).toFixed(1)}z`
        for (let s = 0; s < Math.round(v * SEG); s++) parts[s < SEG * 0.6 ? 'low' : s < SEG * 0.85 ? 'mid' : 'high'] += seg(s)
        if (pk > 0.01) parts.peak += seg(Math.round(pk * SEG) - 1)
      })
      for (const [k, v] of Object.entries(parts)) set(k, v)
    }
    const out = { mono: d.outMono, L: d.outL, R: d.outR, processed: d.proc }
    for (const c of curves) set(c, (out[c]?.length ?? 0) > 1 ? curve(out[c]!) : '')
  })
  return (
    <g ref={root}>
      {mode === 'wave' ? <path data-p="in" fill="#3a4a57" opacity={0.75} />
        : (['low', 'mid', 'high', 'peak'] as const).map((k) => <path key={k} data-p={k} opacity={0.55}
            fill={{ low: 'var(--ok)', mid: 'var(--warn)', high: 'var(--clip)', peak: '#fff' }[k]} />)}
      {curves.map((c) => <path key={c} data-p={c} fill="none" stroke={CURVES[c]} strokeWidth={1.4} opacity={0.9} />)}
    </g>
  )
})

// ---- plot ------------------------------------------------------------------
type Props = {
  bands: Band[]; fs: number; side: 'in' | 'out'; bypass: boolean
  signal: 'off' | 'wave' | 'bars'; curves: readonly Curve[]
  reference?: Band[]                       // Global, drawn dashed while a channel is edited
  other?: Band[][]                         // what the other stage does, drawn dotted: one curve for each list
  selectedId: number | null
  onSelect: (id: number) => void
  onChange: (id: number, patch: Partial<Band>) => void
  onAdd: (frequency: number, gainDb: number) => void
  onRemove: (id: number) => void
}

export default memo(function EqPlot({ bands, fs, side, bypass, signal, curves, reference, other, selectedId, onSelect, onChange, onAdd, onRemove }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<number | null>(null)
  const [size, setSize] = useState({ w: 1200, h: 380 })
  useLayoutEffect(() => {
    const el = box.current!
    const measure = () => setSize({ w: Math.max(280, el.clientWidth), h: Math.max(200, el.clientHeight) })
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    return () => watch.disconnect()
  }, [])

  // ±12 dB is easier to read; ±24 dB when a band or the sum needs it. Fixed while
  // dragging, so the scale does not jump under the pointer.
  const need = useMemo(() => {
    const fr = Array.from({ length: 80 }, (_, i) => F_MIN * Math.pow(1000, i / 79))
    return Math.max(...bands.map((b) => (HAS_GAIN[b.type] ? Math.abs(b.gainDb) : 0)), ...responseDb(bands, fr, fs)) > 12 ? 24 : 12
  }, [bands, fs])
  const [range, setRange] = useState(12)
  useEffect(() => { if (drag.current == null) setRange(need) }, [need])
  const g = useMemo(() => geometry(size.w, size.h, range), [size, range])

  const shapes = useMemo(() => {
    const xs: number[] = []
    for (let x = g.x0; x <= g.x1; x += 2) xs.push(x)
    const fr = xs.map(g.f)
    const path = (b: Band[], far?: boolean) => {
      const db = responseDb(b, fr, fs)
      // A single band is drawn only where it does something. Otherwise many of
      // them lie on top of each other along the zero line.
      return line(xs, db.map(g.curve), far ? db.map((v) => Math.abs(v) > 0.05) : undefined)
    }
    return { sum: path(bands), each: bands.map((b) => (b.enabled ? path([b], b.id !== selectedId) : '')), ref: reference?.length ? path(reference) : '', other: (other ?? []).map((b) => path(b)) }
  }, [bands, reference, other, fs, g, selectedId])

  const from = useRef<DOMRect>()                                        // where the drawing was when a point was grabbed: see RoutingView.tsx
  const at = (e: { clientX: number; clientY: number }, r = svg.current!.getBoundingClientRect()) => {
    const z = r.width / size.w   // see Zoom.tsx
    return { f: Math.round(clamp(g.f((e.clientX - r.left) / z), F_MIN, F_MAX)), db: Math.round(clamp(g.db((e.clientY - r.top) / z), -24, 24) * 10) / 10 }
  }

  // A finger covers several points: it takes the nearest one, and moves it from where it is.
  const off = useRef({ x: 0, y: 0 })
  const nearest = (e: { clientX: number; clientY: number }) => {
    const r = from.current!, z = r.width / size.w
    return bands.map((b) => ({ id: b.id, x: r.left + g.x(b.frequency) * z - e.clientX, y: r.top + g.y(HAS_GAIN[b.type] ? b.gainDb : 0) * z - e.clientY })).reduce((a, b) => (Math.hypot(b.x, b.y) < Math.hypot(a.x, a.y) ? b : a))
  }

  // The wheel sets Q. React listens passively, so scrolling the page could not be
  // stopped there.
  const latest = useRef({ bands, onChange })
  latest.current = { bands, onChange }
  useEffect(() => {
    const el = svg.current!
    const wheel = (e: WheelEvent) => {
      const id = Number((e.target as Element).closest('[data-band]')?.getAttribute('data-band') ?? NaN)
      const b = latest.current.bands.find((x) => x.id === id)
      if (!b) return
      e.preventDefault()
      latest.current.onChange(b.id, { q: Math.round(clamp(b.q * (e.deltaY > 0 ? 0.92 : 1.08), 0.1, 18) * 100) / 100 })
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  const key = (e: React.KeyboardEvent, b: Band) => {
    const fine = e.shiftKey, semi = Math.pow(2, 1 / (fine ? 48 : 12))
    const gain = (d: number) => HAS_GAIN[b.type] && onChange(b.id, { gainDb: Math.round(clamp(b.gainDb + d * (fine ? 0.1 : 0.5), -24, 24) * 10) / 10 })
    const freq = (m: number) => { const f = Math.round(b.frequency * m); onChange(b.id, { frequency: clamp(f === b.frequency ? f + Math.sign(m - 1) : f, F_MIN, F_MAX) }) }
    const q = (m: number) => onChange(b.id, { q: Math.round(clamp(b.q * m, 0.1, 18) * 100) / 100 })
    const act: Record<string, () => void> = {
      ArrowUp: () => gain(1), ArrowDown: () => gain(-1), ArrowRight: () => freq(semi), ArrowLeft: () => freq(1 / semi),
      '+': () => q(1.1), '=': () => q(1.1), '-': () => q(1 / 1.1), Delete: () => onRemove(b.id), Backspace: () => onRemove(b.id),
    }
    if (e.metaKey || e.ctrlKey || !act[e.key]) return
    e.preventDefault()
    act[e.key]()
  }

  const dropped = () => { drag.current = null; setRange(need) }
  const step = range / 2
  return (
    <div className={`plot ${bypass ? 'bypassed' : ''}`} ref={box}>
      <svg ref={svg} viewBox={`0 0 ${size.w} ${size.h}`} role="group" aria-label="EQ curve"
        onDoubleClick={(e) => { if ((e.target as Element).closest('[data-band]')) return; const p = at(e); onAdd(p.f, p.db) }}>
        {signal !== 'off' && <Signal g={g} side={side} mode={signal} curves={curves} />}
        {TICKS.map((f) => (
          <g key={f}>
            <line x1={g.x(f)} x2={g.x(f)} y1={g.y0} y2={g.y1} stroke="#2a2d31" />
            <text x={g.x(f)} y={g.h - 9} textAnchor={f === F_MIN ? 'start' : f === F_MAX ? 'end' : 'middle'}>{hz(f)}</text>
          </g>
        ))}
        {[2, 1, 0, -1, -2].map((k) => (
          <g key={k}>
            <line x1={g.x0} x2={g.x1} y1={g.y(k * step)} y2={g.y(k * step)} stroke={k ? '#2a2d31' : '#666b71'} />
            <text x={g.x0 - 8} y={g.y(k * step) + 4} textAnchor="end">{k > 0 ? '+' : k < 0 ? '−' : ''}{Math.abs(k * step)}</text>
          </g>
        ))}
        <clipPath id="plot-area"><rect x={g.x0} y={g.y0} width={g.x1 - g.x0} height={g.y1 - g.y0} /></clipPath>
        <g className="curves" clipPath="url(#plot-area)">
          {shapes.other.map((d, i) => <path key={i} className="other" d={d} fill="none" stroke="var(--warn)" strokeWidth={1.8} strokeDasharray="1.5 5" strokeLinecap="round" />)}
          {shapes.ref && <path d={shapes.ref} fill="none" stroke="var(--dim)" strokeWidth={1.5} strokeDasharray="6 4" />}
          {bands.map((b, i) => shapes.each[i] && (b.id === selectedId
            ? <path key={b.id} d={`${shapes.each[i]}L${g.x1} ${g.y(0)}L${g.x0} ${g.y(0)}Z`} fill="var(--accent)" opacity={0.24} />
            : <path key={b.id} d={shapes.each[i]} fill="none" stroke="var(--accent)" opacity={0.28} />))}
          <path d={shapes.sum} fill="none" stroke="#fff" strokeWidth={2.6} strokeLinejoin="round" />
        </g>
        {bands.map((b, i) => {
          const sel = b.id === selectedId
          const gain = HAS_GAIN[b.type] ? b.gainDb : 0
          return (
            <g key={b.id} data-band={b.id} className={`handle ${sel ? 'sel' : ''} ${b.enabled ? '' : 'off'}`} transform={`translate(${g.x(b.frequency)} ${g.y(gain)})`}
              tabIndex={0} role="slider" aria-label={`Band ${i + 1}, ${TYPE_LABEL[b.type]}`} aria-valuemin={-24} aria-valuemax={24} aria-valuenow={gain}
              aria-valuetext={`${hzText(b.frequency)}, ${dbText(gain)} dB, Q ${b.q.toFixed(2)}`}
              onFocus={() => onSelect(b.id)} onKeyDown={(e) => key(e, b)}
              onPointerDown={(e) => { if (e.button) return; from.current = svg.current!.getBoundingClientRect(); const got = e.pointerType === 'touch' ? nearest(e) : { id: b.id, x: 0, y: 0 }; drag.current = got.id; off.current = got; onSelect(got.id); e.currentTarget.setPointerCapture(e.pointerId) }}
              onPointerMove={(e) => {
                const t = e.currentTarget.hasPointerCapture(e.pointerId) && bands.find((x) => x.id === drag.current)
                if (!t) return
                const p = at({ clientX: e.clientX + off.current.x, clientY: e.clientY + off.current.y }, from.current)
                onChange(t.id, HAS_GAIN[t.type] ? { frequency: p.f, gainDb: p.db } : { frequency: p.f })
              }}
              onPointerUp={dropped} onPointerCancel={dropped}>
              {TOUCH && <circle className="grip" r={24} />}<circle r={sel ? 13 : 11} />
              <text y={4.5} textAnchor="middle">{i + 1}</text>
            </g>
          )
        })}
      </svg>
      {bypass && <span className="badge">Off: the sound passes unchanged</span>}
    </div>
  )
})
