import { useEffect, useRef, useState } from 'react'
import { deconvolve, Shot, Sweep } from './measure'
import type { Role } from './speakerSetup'
import type { Engine } from './useEngine'

// Playing and recording sweeps: for a measurement, and to check a correction.

// The last choice of microphone and grid, for the next measurement on this Mac.
export type Prefs = { mic: string; micChannel: number; cal: { name: string; db: number[] } | null; cols: number; rows: number; step: number; level: number | null; auto: boolean }
const DEFAULTS: Prefs = { mic: '', micChannel: 0, cal: null, cols: 3, rows: 3, step: 15, level: null, auto: false }
const KEY = 'vsc.measure'
export function usePrefs() {
  const [s, setS] = useState<Prefs>(() => { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') } } catch { return DEFAULTS } })
  const set = (p: Partial<Prefs>) => setS((o) => { const n = { ...o, ...p }; try { localStorage.setItem(KEY, JSON.stringify(n)) } catch { /* only for this time */ } return n })
  return [s, set] as const
}

export const SECONDS = 5.5
export class Stopped extends Error {}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const post = async (url: string, body: unknown = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => { throw new Error('The VSC engine did not answer.') })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(d.error || 'The measurement did not start.')
  return d
}
export const seconds = (n: number) => (n > 2 ? SECONDS + 2.1 * (n - 1) + 2.4 : (SECONDS + 0.8) * n + 1)       // of one recording
export const sideName = (ch: number, of: number) => (of < 2 ? 'the loudspeaker' : ch ? 'the right loudspeaker' : 'the left loudspeaker')

export function useSweeps(e: Engine) {
  const [s, set] = usePrefs()
  const [now, setNow] = useState<{ text: string; progress: number } | null>(null)
  const [error, setError] = useState('')
  const stop = useRef(false)
  useEffect(() => () => { if (busy.current) { stop.current = true; post('/api/measure/cancel').catch(() => {}) } }, [])
  const busy = useRef(false)
  const mic = e.inputDevices.find((d) => d.uid === s.mic)

  const level = useRef(s.level)
  level.current = s.level

  // One shot for each channel. They play one after the other in one recording, so it is known which arrives first.
  // subs: which of them are subwoofers. through: with the correction; or the signals of the loudspeakers, through everything.
  const sweep = async (channels: number[], levelDb: number, text: string, seconds = SECONDS, through: boolean | Role[] = false, subs?: boolean[]): Promise<Shot[]> => {
    setNow({ text, progress: 0 })
    const { id } = await post('/api/measure/start', { mic: s.mic, micChannel: s.micChannel, ...(Array.isArray(through) ? { signals: through } : channels.length > 2 || subs ? { channels } : { channel: channels[0], ...(channels.length > 1 && { then: channels[1] }) }), levelDb, seconds, throughEq: !!through })
    for (;;) {
      if (stop.current) { await post('/api/measure/cancel').catch(() => {}); throw new Stopped() }
      await sleep(120)
      const d = await fetch('/api/measure').then((r) => r.json()).catch(() => { throw new Error('The VSC engine did not answer.') }) as Sweep & { id: number; state: string; error: string; progress: number }
      if (d.id !== id || d.state === 'failed' || d.state === 'idle') throw new Error(d.error || 'The measurement was interrupted.')
      setNow({ text, progress: d.progress })
      if (d.state !== 'done') continue
      const raw = await fetch('/api/measure/recording').then((r) => { if (!r.ok) throw new Error('The recording was lost.'); return r.arrayBuffer() })
      return deconvolve(new Float32Array(raw), d, subs)
    }
  }
  // Starts quietly and goes up only as far as needed.
  const findLevel = async (channel: number) => {
    let to = -45
    for (let i = 0; i < 6; i++) {
      const [shot] = await sweep([channel], to, `Finding the right level: ${to} dB`, 1.5)
      if (shot.peak > 0.9) { to -= 12; break }
      const missing = Math.min(45 - shot.snrDb, 20 * Math.log10(0.4 / Math.max(shot.peak, 1e-4)))
      if (missing < 3 || to >= -12) break
      to = Math.min(-12, to + Math.round(Math.min(10, missing)))
    }
    set({ level: to }); level.current = to
  }
  // Every loudspeaker, at one position of the microphone.
  const measure = async (channels: number[], text: string, subs?: boolean[]) => {
    if (level.current === null) await findLevel(channels[0])
    const shots = await sweep(channels, level.current ?? -30, text, SECONDS, false, subs)
    if (shots.some((x) => x.peak > 0.985)) { set({ level: null }); throw new Error('The microphone was overloaded. Turn its gain down, then measure here again.') }
    return shots
  }
  const session = async (work: () => Promise<void>) => {
    stop.current = false; busy.current = true; setError('')
    try { await work() } catch (x) { if (!(x instanceof Stopped)) setError((x as Error).message) } finally { busy.current = false; setNow(null) }
  }
  return { s, set, mic, now, setNow, error, setError, stop, sweep, measure, session }
}
export type Sweeps = ReturnType<typeof useSweeps>
