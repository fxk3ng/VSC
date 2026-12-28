import { useRef, useState } from 'react'

// What Undo takes back, the last step first. A slider that is dragged is one step.
const SAME_MS = 800, MOST = 120

export function useSteps() {
  const past = useRef<{ what: string; at: number; back: () => void }[]>([]), [count, setCount] = useState(0)
  const counted = () => setCount(past.current.length)
  return {
    count, canUndo: count > 0,
    // Whether it belongs to the last step, which is then the one that goes back.
    add: (what: string, back: () => void): boolean => {
      const at = Date.now(), top = past.current[past.current.length - 1]
      if (top?.what === what && at - top.at < SAME_MS) { top.at = at; return true }
      past.current = [...past.current.slice(1 - MOST), { what, at, back }]; counted(); return false
    },
    undo: () => { const s = past.current.pop(); counted(); s?.back() },
    // Without `which`: all of them.
    forget: (which?: (what: string) => boolean) => { past.current = which ? past.current.filter((s) => !which(s.what)) : []; counted() },
  }
}
