import { useEffect, useRef } from 'react'

// Fetches a URL again and again while `on` is true. The next request starts only
// after the last one ended, so a slow engine never gets a queue of them, and a
// hidden page asks for nothing.
export function usePoll<T>(url: string, ms: number, on: boolean, onData: (d: T) => void) {
  const latest = useRef(onData)
  latest.current = onData
  useEffect(() => {
    if (!on) return
    let timer = 0
    let alive = true
    const tick = async () => {
      const start = performance.now()
      if (!document.hidden) {
        try {
          const r = await fetch(url)
          const d = await r.json()
          if (alive && r.ok) latest.current(d)
        } catch { /* the connection state is shown elsewhere */ }
      }
      if (alive) timer = window.setTimeout(tick, document.hidden ? 1000 : Math.max(0, ms - (performance.now() - start)))
    }
    tick()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [url, ms, on])
}

// Keep the old object if nothing changed, so React has nothing to redraw.
export const keep = <T,>(next: T) => (prev: T): T => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)

// A callback whose identity never changes but which always runs the latest code.
export function useStable<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
  const ref = useRef(fn)
  ref.current = fn
  return useRef((...a: A) => ref.current(...a)).current
}
