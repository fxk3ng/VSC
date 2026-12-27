import { useEffect, useRef, type RefObject } from 'react'
import { gainToPos } from './RoutingView'

// Meters. The engine is asked about 25 times a second. In between, every bar glides on
// to the last value, so it moves with each picture the screen shows. All bars share one
// loop, which runs only while something moves, and none of it goes through React.
const RISE_MS = 12, FALL_MS = 40
const moving = new Set<Glide>()
let frame = 0, last = 0

function step(t: number) {
  const dt = Math.min(100, Math.max(1, t - last))
  last = t
  for (const g of moving) if (!g.move(dt)) moving.delete(g)
  frame = moving.size ? requestAnimationFrame(step) : 0
}

export class Glide {
  private now = -1            // nothing drawn yet
  private to = 0
  constructor(private draw: (frac: number) => void) {}
  // level: linear. The bar has the scale of the faders.
  set(level: number) {
    this.to = gainToPos(level)
    if (this.now < 0) this.draw(this.now = this.to)
    if (this.to === this.now) return
    moving.add(this)
    if (!frame) { last = performance.now(); frame = requestAnimationFrame(step) }
  }
  move(dt: number) {
    const left = (this.to - this.now) * Math.exp(-dt / (this.to > this.now ? RISE_MS : FALL_MS))
    this.now = Math.abs(left) < 0.0005 ? this.to : this.to - left
    this.draw(this.now)
    return this.now !== this.to
  }
  stop() { moving.delete(this) }
}

// For bars that a view has drawn, each with its own data-m.
export function useBars(root: RefObject<Element>, draw: (el: HTMLElement, key: string, frac: number) => void) {
  const bars = useRef(new Map<string, Glide>()), latest = useRef(draw)
  latest.current = draw
  useEffect(() => () => { for (const g of bars.current.values()) g.stop() }, [])
  return (key: string, level: number) => {
    let g = bars.current.get(key)
    if (!g) {
      let el: HTMLElement | null = null
      g = new Glide((frac) => {
        if (!el?.isConnected) el = root.current?.querySelector<HTMLElement>(`[data-m='${key}']`) ?? null
        if (el) latest.current(el, key, frac)
      })
      bars.current.set(key, g)
    }
    g.set(level)
  }
}
