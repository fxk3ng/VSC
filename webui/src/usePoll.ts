import { useEffect, useRef } from 'react'
import { inTime } from './api'
import { onChange, type Part } from './sync'

// Fetches a URL again and again while `on` is true. The next request starts only
// after the last one ended, so a slow engine never gets a queue of them, and a
// hidden page asks for nothing. With a `part` also at once when that has changed.
export function usePoll<T>(url: string, ms: number, on: boolean, onData: (d: T) => void, part?: Part) {
  const latest = useRef(onData)
  latest.current = onData
  useEffect(() => {
    if (!on) return
    let timer = 0
    let alive = true, asking = false, again = false
    const tick = async () => {
      if (asking) { again = true; return }                  // the answer on its way may be from before
      window.clearTimeout(timer); asking = true; again = false
      const start = performance.now()
      if (!document.hidden) {
        try {
          const r = await fetch(url, { signal: inTime() })
          const d = await r.json()
          if (alive && r.ok) latest.current(d)
        } catch { /* the connection state is shown elsewhere */ }
      }
      asking = false
      if (alive) timer = window.setTimeout(tick, again ? 0 : document.hidden ? 1000 : Math.max(0, ms - (performance.now() - start)))
    }
    tick()
    const seen = () => { if (!document.hidden) tick() }, off = part && onChange(part, tick)
    document.addEventListener('visibilitychange', seen)
    return () => { alive = false; window.clearTimeout(timer); off?.(); document.removeEventListener('visibilitychange', seen) }
  }, [url, ms, on, part])
}

// Keep the old object if nothing changed, so React has nothing to redraw.
export const keep = <T,>(next: T) => (prev: T): T => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)

// A callback whose identity never changes but which always runs the latest code.
export function useStable<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
  const ref = useRef(fn)
  ref.current = fn
  return useRef((...a: A) => ref.current(...a)).current
}
