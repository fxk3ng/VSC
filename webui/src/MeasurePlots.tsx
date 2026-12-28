import { useLayoutEffect, useRef, useState } from 'react'
import { FREQS, Shot, Window, windowAt } from './measure'
import { dbText, hzText } from './EqPlot'

export const COLORS = { measured: '#c98a10', after: '#3f8fe0', check: '#2a9d63' }
const TICKS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
const short = (f: number) => (f >= 1000 ? `${f / 1000}k` : `${f}`)

function useWidth() {
  const box = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(900)
  useLayoutEffect(() => {
    const el = box.current!, watch = new ResizeObserver(() => setW(Math.max(280, el.clientWidth)))
    setW(Math.max(280, el.clientWidth)); watch.observe(el)
    return () => watch.disconnect()
  }, [])
  return [box, w] as const
}

export type Line = { name: string; color: string; db: number[]; dashed?: boolean }

// Levels against frequency. `spread`: how much the positions differ, drawn around the first line.
// `upTo`: show only the bass, up to there.
export function LevelPlot({ lines, spread, range, upTo = 20000, name = 'Level of the loudspeakers against frequency. The same numbers are in the table below.', note = 'dB around the average level' }: { lines: Line[]; spread?: number[]; range: [number, number]; upTo?: number; name?: string; note?: string }) {
  const [box, w] = useWidth()
  const [at, setAt] = useState<number | null>(null)
  const h = upTo < 20000 ? 240 : 300, octaves = Math.log2(upTo / 20), freqs = FREQS.filter((f) => f <= upTo * 1.001), x0 = 44, x1 = w - 14, y0 = 12, y1 = h - 26, top = 15, bottom = -25
  const x = (f: number) => x0 + Math.min(1, Math.log2(f / 20) / octaves) * (x1 - x0)
  const y = (d: number) => y0 + (top - d) / (top - bottom) * (y1 - y0)
  const path = (all: number[]) => all.slice(0, freqs.length).map((d, i) => `${i ? 'L' : 'M'}${x(FREQS[i]).toFixed(1)} ${y(Math.max(-90, Math.min(90, d))).toFixed(1)}`).join('')
  const first = lines[0]?.db
  const band = first && spread && `${path(first.map((d, i) => d + spread[i]))}L${[...freqs.keys()].reverse().map((i) => `${x(FREQS[i]).toFixed(1)} ${y(first[i] - spread[i]).toFixed(1)}`).join('L')}Z`
  const move = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect(), f = 20 * 2 ** (octaves * ((e.clientX - r.left) * w / r.width - x0) / (x1 - x0))
    setAt(f < 20 || f > upTo ? null : Math.round(Math.log2(f / 20) * 48))
  }
  return (
    <div className="mplot" ref={box}>
      <div className="row">
        {lines.map((l) => <span key={l.name} className="legend"><i style={l.dashed ? { background: `repeating-linear-gradient(90deg, ${l.color} 0 4px, transparent 4px 7px)`, width: 18 } : { background: l.color, width: 18 }} />{l.name}
          {at !== null && FREQS[at] && <b>{dbText(l.db[at])}</b>}</span>)}
        <span className="dim">{at !== null && FREQS[at] ? hzText(FREQS[at]) : note}</span>
      </div>
      <svg width={w} height={h} role="img" aria-label={name} onPointerMove={move} onPointerLeave={() => setAt(null)}>
        <defs><clipPath id="mclip"><rect x={x0} y={y0} width={x1 - x0} height={y1 - y0} /></clipPath></defs>
        {[10, 0, -10, -20].map((d) => <g key={d}><line x1={x0} x2={x1} y1={y(d)} y2={y(d)} stroke={d ? '#24272a' : '#3a3e43'} /><text x={x0 - 8} y={y(d) + 4} textAnchor="end">{d}</text></g>)}
        {TICKS.filter((f) => f <= upTo && (w > 460 || f !== 10000)).map((f) => <g key={f}><line x1={x(f)} x2={x(f)} y1={y0} y2={y1} stroke="#24272a" /><text x={x(f)} y={h - 8} textAnchor={f === upTo ? 'end' : 'middle'}>{short(f)}</text></g>)}
        <g clipPath="url(#mclip)">
          {band && <path d={band} fill={lines[0].color} opacity={0.22} />}
          {lines.map((l) => <path key={l.name} d={path(l.db)} fill="none" stroke={l.color} strokeWidth={l.dashed ? 1.5 : 2} strokeDasharray={l.dashed ? '5 4' : undefined} strokeLinejoin="round" />)}
          {([[x0, x(range[0])], [x(range[1]), x1]] as const).map(([a, b], i) => b - a > 1 && <rect key={i} x={a} y={y0} width={b - a} height={y1 - y0} fill="#0c0d0e" opacity={0.6} />)}
        </g>
        {at !== null && FREQS[at] && <line x1={x(FREQS[at])} x2={x(FREQS[at])} y1={y0} y2={y1} stroke="#a3a8ae" />}
      </svg>
    </div>
  )
}

// Reverberation times in octaves. Between least and most it is good.
export function TimePlot({ bands, lines, least, most }: { bands: number[]; lines: { name: string; color: string; at: number[]; dashed?: boolean }[]; least: number; most: number[] }) {
  const [box, w] = useWidth(), h = 200, x0 = 38, x1 = w - 8, y0 = 12, y1 = h - 26, top = Math.max(0.8, Math.ceil(Math.max(...lines.flatMap((l) => l.at)) * 5 + 0.2) / 5)
  const x = (i: number) => x0 + 18 + i / (bands.length - 1) * (x1 - x0 - 36), y = (t: number) => y1 - t / top * (y1 - y0), step = top > 2 ? 0.5 : 0.2
  // A band that could not be measured leaves a gap.
  const path = (t: number[]) => t.map((v, i) => (v ? `${t[i - 1] ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}` : '')).join('')
  return (
    <div className="mplot" ref={box}>
      <div className="row">{lines.map((l) => <span key={l.name} className="legend"><i style={l.dashed ? { background: `repeating-linear-gradient(90deg, ${l.color} 0 4px, transparent 4px 7px)`, width: 18 } : { background: l.color, width: 18 }} />{l.name}</span>)}<span className="legend dim"><i style={{ background: '#1d3a2c', width: 18, height: 12 }} />Good for listening</span></div>
      <svg width={w} height={h} role="img" aria-label="Reverberation time against frequency. The numbers are at the end of the page.">
        <path d={`M${x0} ${y(most[0])}${most.map((v, i) => `L${x(i)} ${y(v)}`).join('')}L${x1} ${y(most[most.length - 1])}V${y(least)}H${x0}Z`} fill="#1d3a2c" />
        {Array.from({ length: Math.floor(top / step + 1e-6) + 1 }, (_, i) => i * step).map((t) => <g key={t}><line x1={x0} x2={x1} y1={y(t)} y2={y(t)} stroke={t ? '#24272a' : '#3a3e43'} /><text x={x0 - 8} y={y(t) + 4} textAnchor="end">{t.toFixed(1)}</text></g>)}
        {bands.map((f, i) => <text key={f} x={x(i)} y={h - 8} textAnchor="middle">{short(f)}</text>)}
        {lines.map((l) => <g key={l.name}><path d={path(l.at)} fill="none" stroke={l.color} strokeWidth={l.dashed ? 1.5 : 2} strokeDasharray={l.dashed ? '5 4' : undefined} strokeLinejoin="round" />
          {!l.dashed && l.at.map((v, i) => v > 0 && <circle key={i} cx={x(i)} cy={y(v)} r={4} fill={l.color} stroke="#0c0d0e" strokeWidth={2} />)}</g>)}
      </svg>
    </div>
  )
}

// What arrives after the direct sound, and what the window keeps of it.
export function ArrivalPlot({ shot, window: win }: { shot: Shot; window: Window }) {
  const [box, w] = useWidth()
  const h = 170, x0 = 44, x1 = w - 14, y0 = 8, y1 = h - 26, from = -2, to = 40
  const x = (ms: number) => x0 + (ms - from) / (to - from) * (x1 - x0), y = (d: number) => y0 + -d / 50 * (y1 - y0)
  const top = Math.abs(shot.ir[shot.direct]) || 1, n = Math.max(1, Math.floor(x1 - x0))
  const bars = Array.from({ length: n }, (_, k) => {
    const i = (k0: number) => shot.direct + Math.floor((from + k0 / n * (to - from)) / 1000 * shot.rate)
    let m = 0
    for (let j = i(k), end = Math.max(i(k + 1), i(k) + 1); j < end; j++) m = Math.max(m, Math.abs(shot.ir[j] ?? 0))
    return Math.max(-50, 20 * Math.log10(m / top + 1e-9))
  })
  const ms = (f: number) => windowAt(f, win) * 1000
  return (
    <div className="mplot" ref={box}>
      <svg width={w} height={h} role="img" aria-label={`Sound arriving after the direct sound. The window ends after ${ms(10000).toFixed(1)} ms in the treble.`}>
        {[0, -20, -40].map((d) => <g key={d}><line x1={x0} x2={x1} y1={y(d)} y2={y(d)} stroke="#24272a" /><text x={x0 - 8} y={y(d) + 5} textAnchor="end">{d}</text></g>)}
        {[0, 10, 20, 30, 40].map((t) => <text key={t} x={x(t)} y={h - 8} textAnchor={t === 40 ? 'end' : 'middle'}>{t} ms</text>)}
        <path d={`M${x0} ${y1}${bars.map((d, k) => `L${x0 + k} ${y(d).toFixed(1)}`).join('')}L${x1} ${y1}Z`} fill={COLORS.measured} opacity={0.8} />
        <rect x={x(Math.min(to, ms(10000)))} y={y0} width={Math.max(0, x1 - x(Math.min(to, ms(10000))))} height={y1 - y0} fill="#0c0d0e" opacity={0.65} />
        <line x1={x(Math.min(to, ms(10000)))} x2={x(Math.min(to, ms(10000)))} y1={y0} y2={y1} stroke="#eceded" />
      </svg>
    </div>
  )
}
