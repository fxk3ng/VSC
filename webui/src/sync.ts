import { useEffect, useRef } from 'react'
import { get } from './api'

// Several pages at once show the same: the window on the Mac, a phone, a tablet. The engine
// has a mark for each part of its settings. A page looks at the marks a few times a second
// and fetches a part again as soon as its mark is another one.

export type Part = 'sound' | 'mic' | 'routing' | 'routingIn' | 'source' | 'monitor' | 'speakers' | 'output' | 'input' | 'apps' | 'tabs' | 'settings' | 'scenes' | 'plugins' | 'presets' | 'measurements' | 'midi'

const marks: Partial<Record<Part, string>> = {}, listeners = new Map<Part, Set<() => void>>()
export const hasMark = (part: Part) => part in marks                    // an engine that tells
export function onChange(part: Part, f: () => void) {
  const all = listeners.get(part) ?? new Set()
  listeners.set(part, all.add(f))
  return () => { all.delete(f) }
}

// Quick while something moves, so that a fader on the other device does not jump.
const IDLE = 250, QUICK = 60, CALM = 2000, NOBODY = 1500                 // no answer, or nothing in it
export function useMarks(on: boolean) {
  useEffect(() => {
    if (!on) return
    let alive = true, round = 0, timer = 0, moved = -Infinity
    // Seen again: at once, before anything outdated can be changed, and without waiting for an answer from before.
    const look = async () => {
      if (document.hidden) return
      const mine = ++round; window.clearTimeout(timer)
      const start = performance.now(), now = await get<Partial<Record<Part, string>>>('/api/changes').catch(() => ({}))
      if (!alive || mine !== round) return
      for (const [part, mark] of Object.entries(now) as [Part, string][]) {
        if (typeof mark !== 'string' || marks[part] === mark) continue
        marks[part] = mark; moved = performance.now()
        listeners.get(part)?.forEach((f) => f())
      }
      const done = performance.now()
      timer = window.setTimeout(look, Math.max(10, (!Object.keys(now).length ? NOBODY : done - moved < CALM ? QUICK : IDLE) - (done - start)))
    }
    look()
    document.addEventListener('visibilitychange', look); window.addEventListener('pageshow', look)
    return () => { alive = false; window.clearTimeout(timer); document.removeEventListener('visibilitychange', look); window.removeEventListener('pageshow', look) }
  }, [on])
}

// What this page changes itself. While that is on its way, an answer of the engine may be
// older than what is shown, so it does not count.
export class Own {
  n = 0
  private busy = 0
  private at = -Infinity
  touch() { this.n++; this.at = performance.now() }
  async run<T>(job: Promise<T>): Promise<T> {
    this.busy++; this.touch()
    try { return await job } finally { this.busy--; this.touch() }
  }
  get sending() { return this.busy > 0 }
  get rests() { return !this.busy && performance.now() - this.at > 120 }
}

// Whether two answers say the same, apart from how finely numbers are counted.
export const alike = (a: any, b: any): boolean => a === b || (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a))
  : !!a && !!b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b) && [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => alike(a[k], b[k])))

// Whose sound is shown: the mode and its output. Sent along with changes of it, so that the engine
// can refuse one from just before another device switched to something else.
export const whose = { place: '' }
export const placed = () => (whose.place ? { place: whose.place } : {})

// Fetches `url` when its part has changed, and again if something of our own came in between.
export function useNews<T>(part: Part, url: string, own: Own, take: (d: T) => void) {
  const latest = useRef(take)
  latest.current = take
  useEffect(() => {
    let alive = true, due = false, asking = false, timer = 0
    const run = async () => {
      window.clearTimeout(timer)
      if (!alive || !due || asking) return
      if (own.rests) {
        due = false; asking = true
        const n = own.n, d = await get<T>(url).catch(() => null)
        asking = false
        if (!alive) return
        if (d && own.n === n && own.rests) latest.current(d)
        else due = true
        if (!d) { timer = window.setTimeout(run, 1000); return }     // no answer
      }
      if (due) timer = window.setTimeout(run, 60)
    }
    const off = onChange(part, () => { due = true; run() })
    return () => { alive = false; window.clearTimeout(timer); off() }
  }, [part, url, own])
}
