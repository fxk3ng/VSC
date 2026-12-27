import type React from 'react'
import { useMemo } from 'react'
import { Band, responseDb } from './dsp'
import { FREQS } from './measure'
import { Switch } from './ui'
import type { Rack } from './useEngine'

// A signal chain: what the sound passes, in this order. Each card says what is
// loaded and whether it is on. A click opens it below.

export const Chain = ({ from, label, children }: { from: string; label: string; children: React.ReactNode }) => (
  <ol className="chain" aria-label={label}><li className="start">{from}</li>{children}</ol>
)

// The filters that a channel passes, one list for each channel that differs.
export const listsOf = (rack: Rack) => {
  const of = (c: number) => [...rack.global, ...(rack.channels[c] ?? [])].filter((b) => b.enabled)
  return rack.channels.some((c, i) => i < 2 && c.length) ? [of(0), of(1)] : [of(-1)]
}
const AT = FREQS.filter((_, i) => i % 6 === 0)
function Mini({ lists, rate, off }: { lists: Band[][]; rate: number; off: boolean }) {
  const paths = useMemo(() => lists.map((l) => responseDb(l, AT, rate).map((d, i) => `${i ? 'L' : 'M'}${(i / (AT.length - 1) * 100).toFixed(1)} ${(20 - 1.5 * Math.max(-12, Math.min(12, d))).toFixed(1)}`).join('')), [lists, rate])
  return <svg className={`mini ${off ? 'off' : ''}`} viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><line x1="0" x2="100" y1="20" y2="20" />{paths.map((d, i) => <path key={i} d={d} />)}</svg>
}

// `stage` is a part with filters, `power` only the switch of another one.
export function Card(p: { title: string; text: string; mark?: string; sel: boolean; onOpen: () => void
  stage?: { rack: Rack; rate: number; off: boolean; onSwitch: (on: boolean) => void }; power?: { off: boolean; onSwitch: (on: boolean) => void } }) {
  const { stage } = p, lists = useMemo(() => (stage ? listsOf(stage.rack) : []), [stage?.rack]), filled = lists.some((l) => l.length), power = stage && filled ? stage : p.power
  return (
    <li className={`card ${p.sel ? 'sel' : ''}`}>
      <button type="button" aria-expanded={p.sel} onClick={p.onOpen}>
        <span className="top"><strong>{p.title}</strong>{stage && filled && <Mini lists={lists} rate={stage.rate} off={stage.off} />}</span>
        <span className="loaded"><span title={p.text}>{p.text}</span>{p.mark && <em>{p.mark}</em>}</span>
      </button>
      {power && <Switch on={!power.off} label={`${p.title} on`} title={`${power.off ? 'Off: the sound passes unchanged' : 'Switch it off to hear the difference'}${p.sel ? ' (B)' : ''}`} onChange={power.onSwitch} />}
    </li>
  )
}
