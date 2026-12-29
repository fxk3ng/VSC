import { useEffect, useRef, useState } from 'react'
import { NO_ANSWER, post } from './api'
import { keep, usePoll } from './usePoll'
import { placed } from './sync'

// What the apps play into VSC: a format such as 5.1.4, the order of its channels, and how these are
// mixed to the loudspeakers or headphones in use. The engine counts all of it, this only shows it.

export type SourceState = {
  format: string; formats: string[]                     // "auto": nothing said
  order: string; orders: Record<string, string[]>       // "own": like none of them
  channels: (string | null)[]                           // what each channel of VSC carries
  even: boolean; evenDb?: number                        // as loud as on loudspeakers of its own, and what that adds
  mixes: boolean                                        // else the wires of Routing count
  to: (string | null)[]; mix: (number | null)[][]       // dB for each channel, over the loudspeakers. null: not connected
  own: Record<string, number | null>                    // "Ls>L": what differs from the usual mix
  made: string[]                                        // by the upmix
  place?: string
}
type Change = Partial<Pick<SourceState, 'format' | 'order' | 'channels' | 'even'>> & { channel?: { index: number; role: string | null }; level?: { from: string; to: string; db: number | null | 'usual' }; mix?: Record<string, number | null> | null }

export const isSource = (d: any): d is SourceState => typeof d?.format === 'string' && Array.isArray(d.channels) && Array.isArray(d.mix) && Array.isArray(d.to)
export const SOURCE_NAMES: Record<string, string> = { L: 'Left', R: 'Right', C: 'Centre', Sub: 'LFE', Ls: 'Surround left', Rs: 'Surround right', Lb: 'Back left', Rb: 'Back right', Tl: 'Top left', Tr: 'Top right', Tbl: 'Top back left', Tbr: 'Top back right',
  Tml: 'Top middle left', Tmr: 'Top middle right', Lw: 'Wide left', Rw: 'Wide right', Cs: 'Back centre', Tc: 'Top centre', Tfc: 'Top front centre' }
export const shortOf = (r: string) => (r === 'Sub' ? 'LFE' : r)        // of a source. The loudspeaker is the subwoofer

// What takes `now` back to `was`. The mix only if both are for the same loudspeakers.
const backTo = (was: SourceState, now: SourceState): Change | null => {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b), c: Change = {}
  if (was.format !== now.format) c.format = was.format
  if (was.format !== 'auto' && (c.format || !same(was.channels, now.channels))) c.channels = was.channels
  if (was.even !== now.even) c.even = was.even
  if (was.format !== 'auto' && same(was.to, now.to) && (c.format ? Object.keys(was.own).length > 0 : !same(was.own, now.own))) c.mix = was.own
  return Object.keys(c).length ? c : null
}

// step: for Undo, by its name.
export function useSource(visible: boolean, place: string, step: (what: string, back: () => void) => void) {
  const [state, setState] = useState<SourceState | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const now = useRef<SourceState | null>(null), queue = useRef<Change[]>([]), sending = useRef(false), shownAt = useRef(place)
  const show = (d: SourceState) => { now.current = d; setState(keep<SourceState | null>(d)) }
  // Another device changed it: a step here, too. Not if it belongs to another output.
  const takeNews = (d: unknown) => {
    if (!isSource(d)) return
    const was = now.current, back = was && shownAt.current === place && d.place === was.place ? backTo(was, d) : null
    shownAt.current = place
    if (back) step(`source elsewhere ${Object.keys(back).join()}`, () => put(back))
    show(d)
  }
  usePoll<unknown>('/api/source', 1000, visible && !busy, takeNews, 'source')
  useEffect(() => { now.current = null }, [place])

  const send = async () => {
    if (sending.current) return
    sending.current = true; setBusy(true); setError('')
    try {
      while (queue.current.length) {
        const d = await post('/api/source', { ...queue.current.shift()!, ...placed() })
        if (d.error) { setError(d.error); queue.current = [] }
        if (!queue.current.length && isSource(d)) show(d)
      }
    } catch { queue.current = []; setError(NO_ANSWER) } finally { sending.current = false; setBusy(false) }
  }
  const put = (c: Change) => { queue.current.push(c); send() }
  const change = (c: Change) => {
    const was = now.current
    if (!was) return
    const back: Change = 'format' in c ? { format: was.format, ...(was.format !== 'auto' && { channels: was.channels }) } : 'even' in c ? { even: was.even } : 'level' in c || 'mix' in c ? { mix: was.own } : { channels: was.channels }
    step(`source ${Date.now()}`, () => put(back))
    if ('format' in c || 'even' in c) show({ ...was, ...(c.even !== undefined && { even: c.even }), ...(c.format && { format: c.format }) })       // at once, the rest follows
    put(c)
  }
  return { state, error, clearError: () => setError(''), change, said: !!state && state.format !== 'auto' }
}
export type Source = ReturnType<typeof useSource>
