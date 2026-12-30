import type React from 'react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { dbToGain, gainDb } from './RoutingView'
import { TOUCH } from './phone'

// Shared controls. Everything here is a native element, so it can be reached and
// used from the keyboard.

type BtnProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { on?: boolean; look?: string }
export const Btn = ({ on, look = '', className = '', ...p }: BtnProps) =>
  <button type="button" aria-pressed={on} className={`btn ${look} ${className}`.trim()} {...p} />

// A fader. The one of the browser jumps to a finger as soon as it is touched, so that scrolling over it
// would change it. Here a finger moves it from where it is, and only along it; across it scrolls the
// page. The box around it needs a position.
export function Range({ v, ...p }: React.InputHTMLAttributes<HTMLInputElement> & { v?: boolean }) {
  const input = useRef<HTMLInputElement>(null), from = useRef<{ x: number; y: number; value: number; on: boolean } | null>(null)
  const move = (e: React.PointerEvent) => {
    const f = from.current, el = input.current
    if (!f || !el) return
    const x = e.clientX - f.x, y = f.y - e.clientY, [along, across] = v ? [y, x] : [x, y]
    if (!f.on) { if (Math.abs(along) < 8 || Math.abs(along) < Math.abs(across)) return; f.on = true; f.x = e.clientX; f.y = e.clientY; e.currentTarget.setPointerCapture(e.pointerId); return }
    const r = el.getBoundingClientRect(), way = v ? r.height : r.width, value = f.value + along / way * (+el.max - +el.min)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, String(value))        // as if the user had moved it, so that React hears of it
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const end = () => { from.current = null }
  return (<>
    <input type="range" ref={input} {...p} />
    {TOUCH && !p.disabled && <span className={`finger ${v ? 'v' : ''}`} aria-hidden="true" onPointerDown={(e) => { from.current = { x: e.clientX, y: e.clientY, value: +input.current!.value, on: false } }} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onClick={(e) => e.preventDefault()} />}
  </>)
}

export function Choice<T extends string>(p: { label: string; value: T; options: readonly (readonly [T, string, string?])[]; onPick: (v: T) => void; look?: string }) {
  return (
    <div className="group" role="group" aria-label={p.label}>
      {p.options.map(([v, text, title]) => <Btn key={v} look={p.look} on={p.value === v} title={title} onClick={() => p.onPick(v)}>{text}</Btn>)}
    </div>
  )
}

// Shows something else without changing anything you hear, so it looks different from a choice.
export function Tabs<T extends string>(p: { label: string; value: T; options: readonly (readonly [T, string, string?])[]; onPick: (v: T) => void; from?: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const key = (x: React.KeyboardEvent) => {
    const d = x.key === 'ArrowRight' ? 1 : x.key === 'ArrowLeft' ? -1 : 0
    if (!d) return
    x.preventDefault()
    const i = (p.options.findIndex(([v]) => v === p.value) + d + p.options.length) % p.options.length
    p.onPick(p.options[i][0]); box.current?.querySelectorAll<HTMLElement>('[role=tab]')[i].focus()
  }
  return (
    <div className="tabs" role="tablist" aria-label={p.label} ref={box} onKeyDown={key}>
      {p.options.map(([v, text, title], i) => <Fragment key={v}>
        {i === 1 && p.from && <span className="dim" role="none">{p.from}</span>}
        <button type="button" role="tab" className="tab" aria-selected={p.value === v} tabIndex={p.value === v ? 0 : -1} title={title} onClick={() => p.onPick(v)}>{text}</button>
      </Fragment>)}
    </div>
  )
}

// On and off, and it says which.
export const Switch = (p: { on: boolean; label: string; title?: string; onChange: (on: boolean) => void }) => (
  <label className="switch" title={p.title}>
    <input type="checkbox" role="switch" aria-label={p.label} checked={p.on} onChange={(e) => p.onChange(e.target.checked)} />
    <span aria-hidden="true">{p.on ? 'On' : 'Off'}</span>
  </label>
)

export const Check = (p: { on: boolean; onChange: (on: boolean) => void; title?: string; disabled?: boolean; children: React.ReactNode }) => (
  <label className="check" title={p.title}>
    <input type="checkbox" checked={p.on} disabled={p.disabled} onChange={(e) => p.onChange(e.target.checked)} />
    {p.children}
  </label>
)

// Says that it worked, for a moment.
export function CopyBtn({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => { if (!copied) return; const t = window.setTimeout(() => setCopied(false), 2500); return () => window.clearTimeout(t) }, [copied])
  return <Btn look="small" style={{ minWidth: 58 }} onClick={() => navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {})}>{copied ? 'Copied' : 'Copy'}</Btn>
}

// Deleting asks once more, on the same button.
export function ConfirmBtn({ onConfirm, label, children, ...p }: { onConfirm: () => void; label: string; children: React.ReactNode } & BtnProps) {
  const [ask, setAsk] = useState(0)                         // its width, so it does not shrink away from the pointer
  return (
    <Btn {...p} aria-label={ask ? `${label}: click again to confirm` : label} look={`${p.look ?? ''} ${ask ? 'mute' : ''}`} on={!!ask || undefined} style={ask ? { ...p.style, minWidth: ask } : p.style}
      onBlur={() => setAsk(0)} onMouseLeave={() => setAsk(0)}
      onClick={(e) => { e.stopPropagation(); if (ask) { setAsk(0); onConfirm() } else setAsk(e.currentTarget.offsetWidth) }}>
      {ask ? 'Sure?' : children}
    </Btn>
  )
}

// A number field. While you type, a value applies as soon as it is in range;
// leaving the field or Enter applies the nearest allowed value, Escape does not.
export function NumField(p: { value: number; min: number; max: number; step: number; digits: number; label: string; disabled?: boolean; onChange: (v: number) => void }) {
  const [text, setText] = useState<string | null>(null)
  const drop = useRef(false)
  const limit = (v: number) => Math.max(p.min, Math.min(p.max, v))
  return (
    <input type="number" className="field" aria-label={p.label} min={p.min} max={p.max} step={p.step} disabled={p.disabled}
      value={text ?? String(+p.value.toFixed(p.digits))}
      onChange={(e) => {
        setText(e.target.value)
        const v = parseFloat(e.target.value)
        if (v >= p.min && v <= p.max) p.onChange(v)
      }}
      onBlur={() => {
        const v = parseFloat(text ?? '')
        if (!drop.current && !isNaN(v) && limit(v) !== p.value) p.onChange(limit(v))
        drop.current = false
        setText(null)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        if (e.key === 'Escape') { drop.current = true; e.currentTarget.blur() }
      }} />
  )
}

// A volume in dB. Nothing applies while typing: "-1" on the way to "-12" would be
// audible. Enter or leaving the field applies it, Escape does not. `max` caps it:
// a browser cannot amplify a tab beyond 0 dB.
export function DbInput(p: { gain: number; onCommit: (g: number) => void; max?: number; title: string }) {
  const [text, setText] = useState<string | null>(null)
  const drop = useRef(false)
  const commit = () => {
    const g = text == null || drop.current ? NaN : dbToGain(text)
    if (!isNaN(g)) p.onCommit(p.max != null ? Math.min(g, p.max) : g)
    drop.current = false
    setText(null)
  }
  return (
    <span className="gain">
      <input className={`field ${Math.abs(p.gain - 1) > 0.001 ? 'changed' : ''}`} value={text ?? gainDb(p.gain)} title={p.title} aria-label={p.title}
        onFocus={(e) => { setText(gainDb(p.gain)); e.currentTarget.select() }}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') { drop.current = true; e.currentTarget.blur() }
        }} />
      dB
    </span>
  )
}

// A panel under its button. Escape or a click elsewhere closes it.
export function Popup(p: { label: React.ReactNode; name: string; title?: string; className?: string; disabled?: boolean; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    window.addEventListener('pointerdown', down)
    return () => window.removeEventListener('pointerdown', down)
  }, [open])
  const close = () => { setOpen(false); button.current?.focus() }
  return (
    <div className="pop-wrap" ref={box} onKeyDown={(e) => { if (e.key === 'Escape' && open && !e.defaultPrevented) close() }}>
      <button type="button" ref={button} className={`btn ${p.className ?? ''}`} title={p.title} disabled={p.disabled} aria-expanded={open} onClick={() => setOpen(!open)}>
        {p.label}<Icon name={open ? 'up' : 'down'} />
      </button>
      {open && <div className="pop" role="dialog" aria-label={p.name}>{p.children(close)}</div>}
    </div>
  )
}

const ICONS = {
  play: 'M1 1 L8 6 L1 11 Z M10 1 H11.8 V11 H10 Z M13 1 H14.8 V11 H13 Z',
  next: 'M2 1 L10 6 L2 11 Z M11 1 H13 V11 H11 Z', prev: 'M14 1 L6 6 L14 11 Z M3 1 H5 V11 H3 Z',
  down: 'M3 4 H13 L8 10 Z', up: 'M3 9 H13 L8 3 Z', right: 'M5 1 L11 6 L5 11 Z',
  sound: 'M1 4 H4 L8 0.8 V11.2 L4 8 H1 Z M10 3.2 Q12.2 6 10 8.8 L11.1 9.7 Q14 6 11.1 2.3 Z', silent: 'M1 4 H4 L8 0.8 V11.2 L4 8 H1 Z M9.6 4 L10.6 3 L12.6 5 L14.6 3 L15.6 4 L13.6 6 L15.6 8 L14.6 9 L12.6 7 L10.6 9 L9.6 8 L11.6 6 Z',
  close: 'M3.4 2 L8 6.6 L12.6 2 L14 3.4 L9.4 8 L14 12.6 L12.6 14 L8 9.4 L3.4 14 L2 12.6 L6.6 8 L2 3.4 Z',
} as const
export const Icon = ({ name }: { name: keyof typeof ICONS }) => (
  <svg width="13" height={name === 'close' ? 13 : 10} viewBox={name === 'close' ? '0 0 16 16' : '0 0 16 12'} aria-hidden="true"><path d={ICONS[name]} fill="currentColor" /></svg>
)
