import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { get, post } from './api'
import { keep, useStable } from './usePoll'
import { Own, useNews } from './sync'
import { useSteps } from './useSteps'
import { Btn, Check, Icon } from './ui'

// Faders moved by a MIDI device. The engine does it; here a fader is chosen for the control that
// is moved next. While that goes on, every fader has a spot on top of it, in all views. The names
// of the faders are in ControlMidi.cpp.

export type MidiLink = { target: string; label: string; device: string; control: string; connected: boolean; at?: number }      // at: where the control stands, 0 to 1, while the fader waits for it
type State = { devices: string[]; links: MidiLink[]; pickup: boolean; learn: string; hint: '' | 'button' | 'turn'; moved: string }
const NOTHING: State = { devices: [], links: [], pickup: true, learn: '', hint: '', moved: '' }
const isState = (d: any): d is State => Array.isArray(d?.links) && Array.isArray(d.devices)

export function useMidi(shown: boolean, report: (x: unknown) => void) {
  const [state, setState] = useState(NOTHING), [assigning, setAssigning] = useState(false), [sel, setSel] = useState<{ target: string; label: string } | null>(null)
  const [own] = useState(() => new Own()), steps = useSteps(), before = useRef<MidiLink[]>([])
  const take = (d: unknown) => { if (isState(d)) setState(keep(d)) }
  const send = (body: object) => own.run(post('/api/midi', body)).then((d) => { if (d.error) report(d.error); else take(d) }, report)
  useNews<unknown>('midi', '/api/midi', own, take)
  useEffect(() => { get('/api/midi').then(take).catch(() => {}) }, [])

  // The devices are only open while they are needed. The engine wants to hear that now and then.
  const open = shown || assigning
  useEffect(() => {
    if (!open) return
    const tell = () => { if (!document.hidden) post('/api/midi', { open: true }).then((d) => { if (own.rests) take(d) }).catch(() => {}) }
    tell()
    const t = window.setInterval(tell, 2000)
    return () => window.clearInterval(t)
  }, [open])

  // Found: a step for Undo.
  const waits = useRef('')
  useEffect(() => {
    const was = waits.current, old = before.current
    waits.current = state.learn
    if (!was || state.learn || sel?.target !== was) return
    const now = state.links.find((l) => l.target === was)
    if (now && JSON.stringify(now) !== JSON.stringify(old.find((l) => l.target === was))) steps.add(`assign ${Date.now()}`, () => send({ links: old }))
  }, [state.learn])

  const none = () => { if (sel) { setSel(null); send({ learn: '' }) } }
  return {
    state, assigning, sel, canUndo: steps.canUndo,
    link: (target: string) => state.links.find((l) => l.target === target),
    pick: (target: string, label: string) => {
      if (sel?.target === target && state.learn === target) return none()
      before.current = state.links; waits.current = ''
      setSel({ target, label }); setState((s) => ({ ...s, learn: target, hint: '' })); send({ learn: target, label })
    },
    none,
    remove: (target: string) => { const old = state.links; steps.add(`remove ${Date.now()}`, () => send({ links: old })); setSel(null); send({ remove: target, learn: '' }) },
    undo: () => { setSel(null); steps.undo() },
    setPickup: (pickup: boolean) => { setState((s) => ({ ...s, pickup })); send({ pickup }) },
    start: () => { setSel(null); setAssigning(true) },
    end: () => { none(); setAssigning(false) },
  }
}
export type Midi = ReturnType<typeof useMidi>
export const MidiContext = createContext<Midi | null>(null)

const short = (control: string) => control.replace('Pitch bend', 'PB').replace(', channel ', '·')
const WAITS = 'The MIDI control stands here. Move it to the fader, then the fader follows'

function Spot({ m, target, label, off }: { m: Midi; target: string; label: string; off?: boolean }) {
  const link = m.link(target), now = m.state.learn === target
  return <button type="button" className={`midi ${m.state.moved === target ? 'moved' : ''} ${link && !link.connected ? 'gone' : ''}`} disabled={off} aria-pressed={now || m.sel?.target === target}
    aria-label={`Assign ${label}${link ? `, now ${link.control}` : ''}`} title={off ? 'Not in use now' : link ? `${link.control}, ${link.device}${link.connected ? '' : ', not connected'}` : `Assign ${label}`}
    onClick={(e) => { e.preventDefault(); e.stopPropagation(); m.pick(target, label) }}>{now ? '…' : link ? short(link.control) : ''}</button>
}

// Goes on top of a fader, in a box of the same size. off: the fader cannot be moved now. place: where
// it is for a control at `at`, if its scale is another one.
export function MidiSpot({ v, place, ...p }: { target: string; label: string; off?: boolean; v?: boolean; place?: (at: number) => number }) {
  const m = useContext(MidiContext), at = m?.link(p.target)?.at
  if (!m) return null
  if (m.assigning) return <Spot m={m} {...p} />
  return at === undefined || p.off ? null : <i className={`midi-at ${v ? 'v' : ''}`} style={{ '--at': place ? place(at) : at } as React.CSSProperties} title={WAITS} />
}
export const Assignable = ({ v, place, children, ...p }: Parameters<typeof MidiSpot>[0] & { children: React.ReactNode }) => <span className={`at-fader ${v ? 'v' : ''}`}>{children}<MidiSpot v={v} place={place} {...p} /></span>

// The same in a drawing.
export function MidiSpotIn({ x, top, bot, ...p }: { x: number; top: number; bot: number; target: string; label: string }) {
  const m = useContext(MidiContext), at = m?.link(p.target)?.at
  if (!m) return null
  if (m.assigning) return <foreignObject x={x - 21} y={top - 9} width={42} height={bot - top + 18}><Spot m={m} {...p} /></foreignObject>
  if (at === undefined) return null
  const y = bot - at * (bot - top)
  return <path className="midi-in" d={`M${x + 17} ${y}l8 -5v10z`}><title>{WAITS}</title></path>
}

// Stays at the bottom of every view until it is done.
export function MidiBar({ m }: { m: Midi }) {
  const { state, sel } = m, link = sel && m.link(sel.target), learning = !!sel && state.learn === sel.target
  const key = useStable((e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) { if (learning) m.none(); else m.end() } })
  useEffect(() => { window.addEventListener('keydown', key); return () => window.removeEventListener('keydown', key) }, [])
  const text = !state.devices.length ? 'No MIDI device is connected. Plug one in, it appears by itself.'
    : learning ? (state.hint === 'button' ? 'That is a button. Move a fader or a knob.' : state.hint === 'turn' ? 'Now turn it back the other way.' : <>Now move a fader or knob on your device for <b>{sel.label}</b>.</>)
    : link ? <><b>{link.control}</b> moves <b>{link.label}</b>. {link.at !== undefined ? 'Bring it to where the fader is, then the fader follows.' : 'Click the next fader.'}</>
    : 'Click a fader. All views have some.'
  return (
    <section className="midi-bar" aria-label="Assign faders">
      <p role="status">{text}</p>
      <Btn disabled={!link} onClick={() => link && m.remove(link.target)} title="This fader is only moved on the screen again">Remove</Btn>
      <Btn disabled={!m.canUndo} onClick={m.undo}>Undo</Btn>
      <Btn look="go" onClick={m.end}>Done</Btn>
    </section>
  )
}

export function MidiSettings({ m, onStart }: { m: Midi; onStart: () => void }) {
  const { devices, links, pickup } = m.state
  return (<>
    <p className="dim">Move the faders of VSC with a MIDI controller: apps, tabs, channels, loudspeakers and EQ.</p>
    <div className="line"><Btn onClick={onStart}>Assign faders</Btn><Btn disabled={!m.canUndo} onClick={m.undo}>Undo</Btn>
      <span className="dim" role="status">{devices.length ? `Connected: ${devices.join(', ')}` : 'No MIDI device is connected.'}</span></div>
    {links.length > 0 && <ul className="midi-links" aria-label="Assigned faders">{links.map((l) => <li key={l.target}><b>{l.label}</b><span className="dim">{l.control}, {l.device}{l.connected ? '' : ', not connected'}</span>
      <Btn look="small plain" aria-label={`Remove ${l.label}`} title="Undo brings it back" onClick={() => m.remove(l.target)}><Icon name="close" /></Btn></li>)}</ul>}
    <div className="line"><Check on={pickup} onChange={m.setPickup} title="Else a fader jumps to where the control stands, and that can be loud">Faders wait until the control has reached them</Check></div>
  </>)
}
