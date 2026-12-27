import { useEffect, useRef, useState } from 'react'
import { keep, usePoll } from './usePoll'

// The loudspeakers at the output, for a subwoofer or more than two of them: where
// each is connected, its level and distance, the crossover and the upmix. The engine
// keeps the setup of each output; this shows it and passes on what was changed.

export type Role = 'L' | 'R' | 'C' | 'Sub' | 'Ls' | 'Rs' | 'Lb' | 'Rb' | 'Tl' | 'Tr'
export type Bus = (Role | null)[]                       // the signals in the order of Routing and their meters. null: nobody
export type Out = { channel: number; plays: Role[] }    // a channel of the output, in the order of EQ and its meters
export type Speaker = { role: Role; wires: number[]; level: number; phase: boolean; distance: number; cut: number; placed: boolean }     // wires: the channels it goes to. cut: Hz, 0 = full range, -1 = the common crossover
export type Sub = { channel: number; level: number; delay: number; phase: boolean; back: boolean }        // one of the subwoofers, on top of what Sub has
export type Wires = Partial<Record<Role, number[]>>
export const OFF_DB = -60                               // a level from here on down is silence
export type Layout = '2' | '3' | '4' | '5' | '7' | '5+2'
export type Setup = { upmix: boolean; layout: Layout; sub: boolean; centre: number; surround: number; crossover: number; solo: Role | null
  outputs: number; shared: boolean; custom: boolean; delayMs: number; speakers: Speaker[]; subs: Sub[]; bus: Bus; outs: Out[] }
type Kept = 'layout' | 'sub' | 'centre' | 'surround' | 'crossover'
export type Change = Partial<Pick<Setup, Kept | 'upmix' | 'solo'>> & { speakers?: ({ role: Role } & Partial<Speaker>)[]; subs?: ({ channel: number } & Partial<Sub>)[]; wires?: Wires | null }     // wires null: as it fits the output

export const NAMES: Record<Role, string> = { L: 'Left', R: 'Right', C: 'Centre', Sub: 'Subwoofer', Ls: 'Surround left', Rs: 'Surround right', Lb: 'Back left', Rb: 'Back right', Tl: 'Top left', Tr: 'Top right' }
export const LAYOUTS: Layout[] = ['3', '4', '5', '7', '5+2']
export const layoutName = (l: Layout, sub: boolean) => `${l[0]}.${sub ? 1 : 0}${l.slice(1)}`       // 5.1+2
export const rolesOf = (l: Layout, sub: boolean): Role[] => ['L', 'R', ...(l === '4' || l === '2' ? [] : ['C'] as const), ...(sub ? ['Sub'] as const : []), ...(l === '3' || l === '2' ? [] : ['Ls', 'Rs'] as const),
  ...(l === '7' ? ['Lb', 'Rb'] as const : l === '5+2' ? ['Tl', 'Tr'] as const : [])]
export const nameOfBus = (bus: Bus) => { const n = bus.filter((r) => r && r !== 'Sub' && r[0] !== 'T').length; return n ? layoutName(`${n}${bus.includes('Tl') ? '+2' : ''}` as Layout, bus.includes('Sub')) : '' }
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
const SAME_MS = 800                                     // a slider that is dragged is one step for Undo

// place: another output has another setup. onBus: EQ and Routing have other channels now.
export function useSpeakerSetup(visible: boolean, place: string, onBus: (bus: Bus, outs: Out[]) => void) {
  const [state, setState] = useState<Setup | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [steps, setSteps] = useState(0)
  const now = useRef<Setup | null>(null), queue = useRef<Change[]>([]), sending = useRef(false), past = useRef<{ what: string; at: number; back: Change | (() => void) }[]>([])
  const show = (u: Setup) => { now.current = u; setState(keep<Setup | null>(u)) }
  const take = (d: Partial<Setup>) => { if (Array.isArray(d.speakers)) { show({ subs: [], ...d } as Setup); onBus(d.bus ?? [], d.outs ?? []) } }
  usePoll<Partial<Setup>>('/api/speakers', 1000, visible && !busy, take)
  useEffect(() => { past.current = []; setSteps(0) }, [place])

  const send = async () => {
    if (sending.current) return
    sending.current = true; setBusy(true); setError('')
    try {
      while (queue.current.length) {
        const d = await fetch('/api/speakers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(queue.current.shift()) }).then((r) => r.json())
        if (d.error) { setError(d.error); queue.current = [] }
        if (!queue.current.length) take(d)              // until then there is something newer
      }
    } catch { queue.current = []; setError('The VSC engine did not answer.') } finally { sending.current = false; setBusy(false) }
  }
  const put = (c: Change) => {
    const last = queue.current.length - 1
    if (last >= 0 && about(queue.current[last]) === about(c)) queue.current[last] = c
    else queue.current.push(c)
    show(changed(now.current!, c)); send()
  }
  const step = (what: string, back: Change | (() => void)) => {
    const t = Date.now(), top = past.current[past.current.length - 1]
    if (top?.what === what && t - top.at < SAME_MS) top.at = t
    else { past.current.push({ what, at: t, back }); setSteps(past.current.length) }
  }
  const change = (c: Change) => {
    const u = now.current
    if (!u) return
    if (!('upmix' in c || 'solo' in c)) {
      const { speakers, subs, wires, ...rest } = c, old = <T extends object>(o: T, from: any) => Object.fromEntries(Object.keys(o).map((k) => [k, from?.[k]])) as T
      const back: Change = { ...old(rest, u), ...(speakers && { speakers: speakers.map((s) => old(s, u.speakers.find((x) => x.role === s.role))) }),
        ...(subs && { subs: subs.map((s) => old(s, u.subs.find((x) => x.channel === s.channel) ?? { channel: s.channel, level: 0, delay: 0, phase: false, back: false })) }), ...(wires !== undefined && { wires: u.custom ? wiresOf(u) : null }) }
      // A wire is a step of its own, however quickly the next one follows.
      step(wires !== undefined ? `wires ${steps} ${Date.now()}` : about(c), back)
    }
    put(c)
  }
  return {
    state, error, clearError: () => setError(''), change, canUndo: steps > 0,
    step,                                               // for what Routing changes beside it
    forget: () => { past.current = past.current.filter((p) => typeof p.back !== 'function'); setSteps(past.current.length) },
    undo: () => { const p = past.current.pop(); setSteps(past.current.length); if (typeof p?.back === 'function') p.back(); else if (p) put(p.back) },
    noise: (role: Role, channel?: number) => fetch('/api/speakers/noise', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role, channel }) })
      .then((r) => r.json()).then((d) => setError(d.error ?? '')).catch(() => setError('The VSC engine did not answer.')),
  }
}
export type SpeakerSetup = ReturnType<typeof useSpeakerSetup>
