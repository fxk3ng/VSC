import { useEffect, useRef, useState } from 'react'
import { get, Later, post, QUICKLY } from './api'
import { Own, placed, useNews } from './sync'
import type { RoutingConfig } from './RoutingView'

// The faders and wires of Routing, for the output or the microphone. Only what was moved is
// sent, so two devices can move different faders at the same time.

type Strip = { gain: number; phase: boolean }
type Patch = { master?: number; inputs?: (Strip | null)[]; outputs?: (Strip | null)[]; matrix?: (boolean[] | null)[] }
const near = (a: number, b: number) => Math.abs(a - b) < 1e-5          // the engine counts in 32 bits
const sameStrip = (a: Strip, b: Strip) => near(a.gain, b.gain) && a.phase === b.phase
const sameRow = (a: boolean[], b: boolean[]) => a.every((x, i) => x === b[i])
const isRouting = (d: any): d is RoutingConfig => Array.isArray(d?.matrix) && Array.isArray(d.inputs) && Array.isArray(d.outputs)
const alike = (a: RoutingConfig, b: RoutingConfig) => a.inputs.length === b.inputs.length && a.outputs.length === b.outputs.length && a.matrix.length === b.matrix.length && a.matrix[0]?.length === b.matrix[0]?.length

// What is different in `to`, as the engine takes it. null: nothing
export function patchOf(from: RoutingConfig, to: RoutingConfig): Patch | null {
  const list = <T,>(a: T[], b: T[], same: (x: T, y: T) => boolean) => { const l = b.map((y, i) => (a[i] !== undefined && (a[i] === y || same(a[i], y)) ? null : y)); return l.some(Boolean) ? l : undefined }
  const p: Patch = { master: near(from.master, to.master) ? undefined : to.master, inputs: list(from.inputs, to.inputs, sameStrip), outputs: list(from.outputs, to.outputs, sameStrip), matrix: list(from.matrix, to.matrix, sameRow) }
  return Object.values(p).some((x) => x !== undefined) ? p : null
}
export const patched = (c: RoutingConfig, p: Patch): RoutingConfig => ({ ...c, master: p.master ?? c.master,
  inputs: c.inputs.map((x, i) => p.inputs?.[i] ?? x), outputs: c.outputs.map((x, i) => p.outputs?.[i] ?? x), matrix: c.matrix.map((r, i) => p.matrix?.[i] ?? r) })

// `a` and what else is in `b`.
const both = (a: Patch, b: Patch): Patch => {
  const list = <T,>(x?: (T | null)[], y?: (T | null)[]) => (x && y ? x.map((v, i) => v ?? y[i]) : x ?? y)
  return { master: a.master ?? b.master, inputs: list(a.inputs, b.inputs), outputs: list(a.outputs, b.outputs), matrix: list(a.matrix, b.matrix) }
}

// step: something for Undo, by its name. Says whether it was added to the last one of that name.
export function useRouting(part: 'routing' | 'routingIn', report: (x: unknown) => void, step: (what: string, back: () => void) => boolean) {
  const url = part === 'routing' ? '/api/routing' : '/api/routing/in'
  const [state, setState] = useState<RoutingConfig | null>(null), [own] = useState(() => new Own()), [later] = useState(() => new Later(40))
  const now = useRef<RoutingConfig | null>(null), known = useRef<RoutingConfig | null>(null)      // what is shown, and what the engine has
  const show = (c: RoutingConfig) => { now.current = c; setState(c) }, at = useRef(placed())

  // Changes from elsewhere shortly after each other are one step, and that takes back all of them. Faders and wires are two.
  const group = useRef<{ back: Patch }>({ back: {} }), stepBack = (back: Patch) => {
    const g = { back }, kind = Object.entries(back).filter(([, v]) => v !== undefined).map(([k]) => k).join()
    if (step(`elsewhere ${kind}`, () => change(g.back))) group.current.back = both(group.current.back, back)
    else group.current = g
  }

  // The engine has `d`. What was moved here since `since` is newer.
  const take = (d: RoutingConfig, since: RoutingConfig | null, undoable: boolean) => {
    const was = now.current
    known.current = d
    if (!was || !since || !alike(was, d)) return show(d)
    const mine = patchOf(since, was), next = mine ? patched(d, mine) : d, back = patchOf(next, was)
    if (!back && was.numInputs === d.numInputs && was.numOutputs === d.numOutputs) return
    if (back && undoable) stepBack(back)
    show(next)
  }
  const send = async () => {
    const sent = now.current, p = sent && known.current && patchOf(known.current, sent)
    if (!p) return
    try {
      const d = await own.run(post(url, part === 'routing' ? { ...p, ...at.current } : p, QUICKLY))
      if (d.error) { report(d.error); load() } else take(isRouting(d) ? d : sent, sent, false)
    } catch (x) { report(x) }
  }
  const push = (c: RoutingConfig) => { show(c); at.current = placed(); own.touch(); later.put(url, send) }
  const change = (p: Patch) => { if (now.current) push(patched(now.current, p)) }
  const load = () => { const n = own.n; get(url).then((d) => { if (isRouting(d) && own.n === n) take(d, null, false) }).catch(() => {}) }
  useNews<RoutingConfig>(part, url, own, (d) => { if (isRouting(d)) take(d, known.current, true) })
  // Closed while an answer is awaited: the rest goes out all the same.
  useEffect(() => { const last = () => { if (own.sending) send() }; window.addEventListener('pagehide', last); return () => window.removeEventListener('pagehide', last) }, [])

  // As a step for Undo, which takes back only what this one has changed.
  const stepTo = (what: string, c: RoutingConfig) => {
    const back = now.current && patchOf(c, now.current)
    if (!back) return
    step(what, () => change(back)); push(c)
  }
  return { state, load, stepTo, take: (d: RoutingConfig) => take(d, null, false), own }
}
