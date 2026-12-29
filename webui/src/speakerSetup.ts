import { useEffect, useRef, useState } from 'react'
import { NO_ANSWER, post } from './api'
import { keep, usePoll } from './usePoll'
import { placed } from './sync'
import { useSteps } from './useSteps'

// The loudspeakers at the output, for a subwoofer or more than two of them: where
// each is connected, its level and distance, the crossover and the upmix. The engine
// keeps the setup of each output; this shows it and passes on what was changed.

export type Role = 'L' | 'R' | 'C' | 'Sub' | 'Ls' | 'Rs' | 'Lb' | 'Rb' | 'Tl' | 'Tr' | 'Tbl' | 'Tbr' | 'Tml' | 'Tmr' | 'Lw' | 'Rw'
export type Bus = (Role | null)[]                       // the signals in the order of Routing and their meters. null: nobody
export type Out = { channel: number; plays: Role[] }    // a channel of the output, in the order of EQ and its meters
export type Speaker = { role: Role; wires: number[]; level: number; phase: boolean; distance: number; cut: number; placed: boolean }     // wires: the channels it goes to. cut: Hz, 0 = full range, -1 = the common crossover
export type Sub = { channel: number; level: number; delay: number; phase: boolean; back: boolean }        // one of the subwoofers, on top of what Sub has
export type Wires = Partial<Record<Role, number[]>>
export const OFF_DB = -60                               // a level from here on down is silence
export type Layout = '2' | '3' | '4' | '5' | '7' | '5+2' | '5+4' | '7+2' | '7+4' | '9+4' | '9+6'       // around you, and above
export type Setup = { upmix: boolean; layout: Layout; sub: boolean; centre: number; surround: number; even: boolean; evenDb?: number; crossover: number; solo: Role | null
  outputs: number; shared: boolean; custom: boolean; delayMs: number; speakers: Speaker[]; subs: Sub[]; bus: Bus; outs: Out[]; place?: string }
type Kept = 'layout' | 'sub' | 'centre' | 'surround' | 'even' | 'crossover'
export type Change = Partial<Pick<Setup, Kept | 'upmix' | 'solo'>> & { speakers?: ({ role: Role } & Partial<Speaker>)[]; subs?: ({ channel: number } & Partial<Sub>)[]; wires?: Wires | null }     // wires null: as it fits the output

export const NAMES: Record<Role, string> = { L: 'Left', R: 'Right', C: 'Centre', Sub: 'Subwoofer', Ls: 'Surround left', Rs: 'Surround right', Lb: 'Back left', Rb: 'Back right', Tl: 'Top left', Tr: 'Top right',
  Tbl: 'Top back left', Tbr: 'Top back right', Tml: 'Top middle left', Tmr: 'Top middle right', Lw: 'Wide left', Rw: 'Wide right' }
export const LAYOUTS: Layout[] = ['3', '4', '5', '5+2', '5+4', '7', '7+2', '7+4', '9+4', '9+6']
export const layoutName = (l: Layout, sub: boolean) => `${l[0]}.${sub ? 1 : 0}${l.slice(1).replace('+', '.')}`       // 5.1.2
export const rolesOf = (l: Layout, sub: boolean): Role[] => ['L', 'R', ...(l === '4' || l === '2' ? [] : ['C'] as const), ...(sub ? ['Sub'] as const : []), ...(l === '3' || l === '2' ? [] : ['Ls', 'Rs'] as const),
  ...(l[0] >= '7' ? ['Lb', 'Rb'] as const : []), ...(l[0] === '9' ? ['Lw', 'Rw'] as const : []), ...(l[1] ? ['Tl', 'Tr'] as const : []), ...(l[2] === '6' ? ['Tml', 'Tmr'] as const : []), ...(l[2] >= '4' ? ['Tbl', 'Tbr'] as const : [])]
export const nameOfBus = (bus: Bus) => { const n = bus.filter((r) => r && r !== 'Sub' && r[0] !== 'T').length, top = bus.filter((r) => r?.[0] === 'T').length; return n ? layoutName(`${n}${top ? `+${top}` : ''}` as Layout, bus.includes('Sub')) : '' }
export const cutOf = (u: Setup, r: Role) => { const c = u.speakers.find((s) => s.role === r)?.cut ?? -1; return c < 0 ? u.crossover : c }

const about = (c: Change) => Object.keys(c).sort().join() + [...(c.speakers ?? []), ...(c.subs ?? [])].map((s) => Object.keys(s).sort().join() + ('role' in s ? s.role : s.channel)).join()
const changed = (u: Setup, { speakers: some, subs: few, wires, ...c }: Change): Setup => {
  const speakers = u.speakers.map((s) => ({ ...s, ...some?.find((x) => x.role === s.role), ...(wires?.[s.role] ? { wires: wires[s.role]! } : {}) }))
  const to = speakers.find((s) => s.role === 'Sub')?.wires ?? []
  const subs = to.map((channel) => ({ level: 0, delay: 0, phase: false, back: false, ...u.subs.find((s) => s.channel === channel), ...few?.find((s) => s.channel === channel), channel }))
  return { ...u, ...c, speakers, subs, ...(wires ? { custom: true, shared: false, outs: u.outs.map((o) => ({ ...o, plays: speakers.filter((s) => s.wires.includes(o.channel)).map((s) => s.role) })) } : {}) }
}
// All wires as they are, with some changed: after that none of them moves by itself.
export const wiresOf = (u: Setup, c: Wires = {}): Wires => ({ ...Object.fromEntries(rolesOf(u.layout, u.sub).map((r) => [r, u.speakers.find((s) => s.role === r)!.wires])), ...c })
// What takes `u` back to `was`, for Undo. null: nothing that has a step.
const KEPT = ['layout', 'sub', 'centre', 'surround', 'even', 'crossover'] as const, OF_ONE = ['level', 'phase', 'distance', 'cut'] as const
const backTo = (was: Setup, u: Setup): Change | null => {
  const kept = KEPT.filter((k) => was[k] !== u[k]), speakers = was.speakers.filter((s) => { const x = u.speakers.find((o) => o.role === s.role); return x && OF_ONE.some((k) => s[k] !== x[k]) })
  const subs = was.subs.filter((s) => { const x = u.subs.find((o) => o.channel === s.channel); return x && JSON.stringify(x) !== JSON.stringify(s) })
  const wires = !!u.bus?.length && !!was.bus?.length && (was.custom !== u.custom || (was.custom && was.speakers.some((s, i) => s.wires.join() !== u.speakers[i]?.wires.join())))       // without signals of its own, the wires belong to Routing
  if (!kept.length && !speakers.length && !subs.length && !wires) return null
  return { ...Object.fromEntries(kept.map((k) => [k, was[k]])), ...(speakers.length && { speakers: speakers.map(({ role, level, phase, distance, cut }) => ({ role, level, phase, distance, cut })) }), ...(subs.length && { subs }), ...(wires && { wires: was.custom ? wiresOf(was) : null }) }
}
const ROUTING = 'routing '                              // steps of the view Routing, which are kept elsewhere

// place: another output has another setup. onBus: EQ and Routing have other channels now.
export function useSpeakerSetup(visible: boolean, place: string, onBus: (bus: Bus, outs: Out[]) => void) {
  const [state, setState] = useState<Setup | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), steps = useSteps()
  const now = useRef<Setup | null>(null), queue = useRef<{ c: Change; at: { place?: string } }[]>([]), sending = useRef(false)
  const show = (u: Setup) => { now.current = u; setState(keep<Setup | null>(u)) }
  const take = (d: Partial<Setup>) => { if (Array.isArray(d.speakers)) { show({ subs: [], ...d } as Setup); onBus(d.bus ?? [], d.outs ?? []) } }
  // Another device changed it: a step for Undo here, too. Not if it belongs to another output.
  const shownAt = useRef(place), takeNews = (d: Partial<Setup>) => {
    const was = now.current, back = was && Array.isArray(d.speakers) && (d.place === undefined ? shownAt.current === place : d.place && d.place === was.place) ? backTo(was, { subs: [], ...d } as Setup) : null
    shownAt.current = place
    if (back) steps.add(`elsewhere ${about(back)}`, () => put(back))
    take(d)
  }
  usePoll<Partial<Setup>>('/api/speakers', 1000, visible && !busy, takeNews, 'speakers')
  useEffect(() => steps.forget(), [place])

  const send = async () => {
    if (sending.current) return
    sending.current = true; setBusy(true); setError('')
    try {
      while (queue.current.length) {
        const { c, at } = queue.current.shift()!, d = await post('/api/speakers', { ...c, ...at })
        if (d.error) { setError(d.error); queue.current = [] }
        if (!queue.current.length) take(d)              // until then there is something newer
      }
    } catch { queue.current = []; setError(NO_ANSWER) } finally { sending.current = false; setBusy(false) }
  }
  const put = (c: Change) => {
    const last = queue.current.length - 1
    if (last >= 0 && about(queue.current[last].c) === about(c)) queue.current[last] = { c, at: placed() }
    else queue.current.push({ c, at: placed() })
    show(changed(now.current!, c)); send()
  }
  const change = (c: Change) => {
    const u = now.current
    if (!u) return
    if (!('upmix' in c || 'solo' in c)) {
      const { speakers, subs, wires, ...rest } = c, old = <T extends object>(o: T, from: any) => Object.fromEntries(Object.keys(o).map((k) => [k, from?.[k]])) as T
      const back: Change = { ...old(rest, u), ...(speakers && { speakers: speakers.map((s) => old(s, u.speakers.find((x) => x.role === s.role))) }),
        ...(subs && { subs: subs.map((s) => old(s, u.subs.find((x) => x.channel === s.channel) ?? { channel: s.channel, level: 0, delay: 0, phase: false, back: false })) }), ...(wires !== undefined && { wires: u.custom ? wiresOf(u) : null }) }
      // A wire is a step of its own, however quickly the next one follows.
      steps.add(wires !== undefined ? `wires ${steps.count} ${Date.now()}` : about(c), () => put(back))
    }
    put(c)
  }
  return {
    state, error, clearError: () => setError(''), change, canUndo: steps.canUndo, undo: steps.undo,
    step: (what: string, back: () => void) => steps.add(ROUTING + what, back),      // for what Routing changes beside it
    reset: () => steps.forget(),
    forget: () => steps.forget((what) => what.startsWith(ROUTING)),
    // Whether it plays.
    noise: (role: Role, channel?: number) => post('/api/speakers/noise', { role, channel }).then((d) => { setError(d.error ?? ''); return !d.error }, () => { setError(NO_ANSWER); return false }),
  }
}
export type SpeakerSetup = ReturnType<typeof useSpeakerSetup>
