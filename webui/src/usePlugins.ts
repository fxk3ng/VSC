import { useEffect, useRef, useState } from 'react'
import { keep, usePoll } from './usePoll'

// The plugin in the playback and the one in the recording. The engine finds, tests
// and runs them; this only shows its state and passes on what was clicked.

export type ChainId = 'playback' | 'recording'
export type Slot = { id: string; name: string; maker: string; problem: string; loaded: boolean; on: boolean
  first: number; count: number; window: boolean; delay: number; delayMs: number; load: number; undo?: { id: string; name: string } }
export type Plugin = { id: string; name: string; maker: string; kind: string; format: string }
// layouts: versions with more or fewer channels out than in. twice: Audio Units that are there as VST3, too.
export type Found = { plugins: Plugin[]; problems: { name: string; problem: string }[]; instruments: number; layouts: number; twice: number }
type State = Record<ChainId, Slot> & { searching: boolean; searched: boolean; position: number; total: number; version: number }

const NONE: Slot = { id: '', name: '', maker: '', problem: '', loaded: false, on: true, first: 1, count: 2, window: false, delay: 0, delayMs: 0, load: 0 }
const EMPTY: State = { playback: NONE, recording: NONE, searching: false, searched: false, position: 0, total: 0, version: 0 }
const stateFrom = (d: Partial<State>): State => ({ ...EMPTY, ...d, playback: { ...NONE, ...d.playback }, recording: { ...NONE, ...d.recording } })

export function usePlugins(visible: boolean) {
  const [state, setState] = useState<State>(EMPTY)
  const [found, setFound] = useState<Found>({ plugins: [], problems: [], instruments: 0, layouts: 0, twice: 0 })
  const [busy, setBusy] = useState(0)                      // answers from before a click are not taken for the news
  const [starting, setStarting] = useState('')             // name of the plugin that is being started
  const [error, setError] = useState('')
  usePoll<Partial<State>>('/api/plugins', state.searching ? 300 : 1000, visible && !busy, (d) => setState(keep(stateFrom(d))))

  const has = useRef(0)
  useEffect(() => {
    if (!visible || !state.version || has.current === state.version) return
    has.current = state.version
    fetch('/api/plugins/found').then((r) => r.json()).then((d) => setFound({ plugins: d.plugins ?? [], problems: d.problems ?? [], instruments: d.instruments ?? 0, layouts: d.layouts ?? 0, twice: d.twice ?? 0 })).catch(() => { has.current = 0 })
  }, [visible, state.version])

  const send = async (what: string, body: object) => {
    setBusy((n) => n + 1); setError('')
    try {
      const d = await fetch(`/api/plugins/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())
      if (d.playback) setState(stateFrom(d))
      if (d.error) setError(d.error)
    } catch { setError('The VSC engine did not answer.') } finally { setBusy((n) => n - 1); setStarting('') }
  }
  const show = (chain: ChainId, change: Partial<Slot>) => setState((s) => ({ ...s, [chain]: { ...s[chain], ...change } }))
  return {
    state, found, error, starting, clearError: () => setError(''),
    search: (again: boolean) => send('search', { again }),
    use: (chain: ChainId, id: string, name: string) => { setStarting(name); return send('use', { chain, id }) },
    undo: (chain: ChainId) => { const u = state[chain].undo; if (u) { setStarting(u.id && u.name); send('undo', { chain }) } },
    setOn: (chain: ChainId, on: boolean) => { if (state[chain].id) { show(chain, { on }); send('switch', { chain, on }) } },
    setChannels: (chain: ChainId, first: number, count: number) => { show(chain, { first, count }); send('channels', { chain, first, count }) },
    window: (chain: ChainId) => send('window', { chain, show: true }),
  }
}
