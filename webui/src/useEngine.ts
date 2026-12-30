import { inApp } from './phone'
import { useEffect, useRef, useState } from 'react'
import { RoutingConfig } from './RoutingView'
import { get, NOT_PAIRED, post as send, QUICKLY } from './api'
import { keep, useStable } from './usePoll'
import { hasMark, Own, placed, useMarks, useNews, whose } from './sync'
import { useRouting } from './useRouting'
import { useApps, type Ducking as Rules } from './useApps'
import { useDevices, type Remote } from './useDevices'
import { useSteps } from './useSteps'
import { useSource } from './useSource'
import { Band, intToLfoShape, intToType, lfoShapeToInt, typeToInt } from './dsp'
import { AutoEqFilter, AutoEqModel, EMPTY_CATALOG, loadCatalog, modelLabel, modelToBands, updateCatalog } from './autoeq'
import { baseOf, CHANGED, measuredWith, NO_ROOM, NONE, TAIL, useLibrary } from './library'
import { usePlugins } from './usePlugins'
import { useMidi } from './midi'
import { Bus, Out, useSpeakerSetup } from './speakerSetup'
import { fetchLoudspeaker, fetchLoudspeakers, Loudspeaker, storedLoudspeakers } from './loudspeakers'

// Everything the page knows about the engine: state, polling and commands. The
// views only draw it. Here: what shapes the sound, and which view shows it. The
// devices are in useDevices.ts, apps and browser tabs in useApps.ts.

export type { InputDevice, Device, Monitor, Feedback } from './useDevices'
export { levels, tabKey } from './useApps'
export type { AppEntry, Browser, BrowserTab, Ducking, NowPlaying, Role, TabMeta } from './useApps'

// active: -1 = Global, 0..N-1 = output channel
export type Rack = { global: Band[]; channels: Band[][]; trimDb?: number }   // trimDb <= 0: headroom for boosts

export const OUT_COLORS = { mono: '#ffb454', L: '#5fd08a', R: '#ff6b6b' }
export const tabDefaults = (active: number) => ({ mono: active < 0 || active >= 2, L: active === 0, R: active === 1 })

export type ServerBand = {
  enabled: boolean; type: number; frequency: number; gainDb: number; q: number
  lfoOn?: boolean; lfoRateHz?: number; lfoDepth?: number; lfoShape?: number
}
export const toServer = (b: Band): ServerBand =>
  ({ enabled: b.enabled, type: typeToInt(b.type), frequency: b.frequency, gainDb: b.gainDb, q: b.q,
     lfoOn: b.lfoOn, lfoRateHz: b.lfoRateHz, lfoDepth: b.lfoDepth, lfoShape: lfoShapeToInt(b.lfoShape) })

// What the user listens with. Each has its own output, EQ and correction. loudspeakers:
// two of them, also with a subwoofer. multichannel: more, and the upmix.
export type Listening = 'headphones' | 'loudspeakers' | 'multichannel'
export type ListeningState = { now: Listening } & Record<Listening, { device: string; deviceName: string; label: string; channel?: number }>   // channel: first of a pair, 0 = all
const inUse = (l: ListeningState) => `${l.now} ${l[l.now]?.channel ?? 0}`
const NOT_KEPT = { device: '', deviceName: '', label: '' }
const NOTHING: ListeningState = { now: 'headphones', headphones: NOT_KEPT, loudspeakers: NOT_KEPT, multichannel: NOT_KEPT }

export type RackData = { global?: ServerBand[]; channels?: ServerBand[][]; numChannels?: number; trimDb?: number; on?: boolean; place?: string; room?: RackData & { on?: boolean; label?: string } }
// The output has two stages: 'out' for the headphones or loudspeakers (and taste),
// 'room' for the room. The microphone has one.
export type Stage = 'out' | 'room' | 'in'
export type RoomState = { on: boolean; label: string }

export type View = 'eq' | 'routing' | 'apps' | 'mic' | 'speakers' | 'measure'
// The view EQ: the part of the signal chain that is open, and what is shown of it.
export type Part = 'plugin' | 'device' | 'room' | 'output'
export type MicPart = 'device' | 'eq' | 'plugin' | 'routing'
export type Tab = 'edit' | 'measured' | 'database' | 'presets'
// What Undo brings back. Both output stages in one list, so that it is always the last change.
type Snapshot = { out: Rack; label: string; room: Rack; roomLabel: string }
const count = (r: Rack) => r.global.length + r.channels.reduce((n, c) => n + c.length, 0)
const same = (a: Rack, b: Rack) => JSON.stringify([a.global, a.channels, a.trimDb ?? 0]) === JSON.stringify([b.global, b.channels, b.trimDb ?? 0])

// What the engine answers, compared with what is shown. It counts in 32 bits and has limits
// (parseBandArray in ControlJson.cpp); neither is a change.
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a)), within = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)), MOST_BANDS = 16
const sameBand = (a: Band, b: Band) => a.type === b.type && a.enabled === b.enabled && a.lfoOn === b.lfoOn && a.lfoShape === b.lfoShape && near(within(a.frequency, 20, 20000), b.frequency)
  && near(within(a.gainDb, -24, 24), b.gainDb) && near(within(a.q, 0.1, 18), b.q) && near(within(a.lfoRateHz, 0.01, 20), b.lfoRateHz) && near(within(a.lfoDepth, 0, 4), b.lfoDepth)
// The bands `now` in place of `was`. They stay the same ones, so that a point that is held stays in the hand.
const bandsFrom = (was: Band[], now: Band[]): Band[] => {
  if (now.length === Math.min(was.length, MOST_BANDS) && now.every((b, i) => sameBand(was[i], b))) return was
  if (now.length === was.length) return now.map((b, i) => (sameBand(was[i], b) ? was[i] : { ...b, id: was[i].id }))
  const left = [...was]
  return now.map((b) => { const i = left.findIndex((x) => sameBand(x, b)); return i < 0 ? b : left.splice(i, 1)[0] })
}
const rackLike = (was: Rack, now: Rack): Rack => {
  const global = bandsFrom(was.global, now.global), channels = now.channels.map((c, i) => bandsFrom(was.channels[i] ?? [], c)), trimDb = near(within(was.trimDb ?? 0, -24, 0), now.trimDb ?? 0) ? was.trimDb : now.trimDb
  const news = global !== was.global || trimDb !== was.trimDb || channels.some((c, i) => (was.channels[i] ? c !== was.channels[i] : c.length > 0)) || was.channels.slice(channels.length).some((c) => c.length > 0)
  return news ? { global, channels, trimDb } : was
}

const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, v: string) => { try { localStorage.setItem(key, v) } catch { /* asked again next time */ } }

export function useEngine() {
  const [showSetup, setShowSetup] = useState(false)
  const [loaded, setLoaded] = useState(false)   // the first EQ answer is in, or failed
  const [listening, setListening] = useState<ListeningState>(NOTHING), phones = listening.now === 'headphones'
  // What headphones have no use for is not there with them.
  const [wanted, showView] = useState<View>(inApp === 'settings' ? 'apps' : (inApp as View | null) ?? 'eq'), view: View = phones && (wanted === 'speakers' || wanted === 'measure') ? 'eq' : wanted
  // EQ/mix exists on two sides: 'out' = physical output (VSC → out); 'in' = the
  // input-processing path (mic → VSC). Each keeps its own rack, bypass & undo.
  const side: 'in' | 'out' = view === 'mic' ? 'in' : 'out'
  const [rackOut, setRackOut] = useState<Rack>({ global: [], channels: [] })
  const [rackIn, setRackIn] = useState<Rack>({ global: [], channels: [] })
  const [rackRoom, setRackRoom] = useState<Rack>({ global: [], channels: [] })
  const [room, setRoom] = useState<RoomState>({ on: true, label: '' })
  const [part, showPart] = useState<Part>('device')
  const [micPart, setMicPart] = useState<MicPart | null>(null)   // null: not chosen yet
  const plugins = usePlugins(view === 'eq' || view === 'mic')
  const pluginOpen = view === 'eq' && part === 'plugin' ? 'playback' : view === 'mic' && micPart === 'plugin' ? 'recording' : null   // Undo and B are about it then
  const [tabOf, setTabOf] = useState<{ device: Tab; room: Tab | null }>({ device: 'edit', room: null })
  const [numChannels, setNumChannels] = useState(2)     // output channel count
  const [numChannelsIn, setNumChannelsIn] = useState(0) // input device channel count
  const [active, setActive] = useState<number>(-1)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [showOut, setShowOut] = useState(tabDefaults(-1))
  const [connected, setConnected] = useState<boolean | null>(null)   // null: not known yet
  const [unpaired, setUnpaired] = useState(false)
  // What went wrong with something that was just clicked. Without an engine nothing works, and the page says so anyway.
  const [problem, setProblem] = useState(''), reachable = useRef(true)
  reachable.current = connected !== false
  const report = (x: unknown) => { if (reachable.current) setProblem(x instanceof Error ? x.message : String(x)) }
  const [showSettings, setShowSettings] = useState(inApp === 'settings')
  // What of the sound, and of the settings, was changed here and is on its way.
  const [own] = useState(() => new Own()), [ownSettings] = useState(() => new Own())
  const dev = useDevices(showSettings || view === 'mic', report, () => { loadIn(); setActive(-1) }, ownSettings), { output, setOutput, setSwitching } = dev
  const apps = useApps(view === 'apps', report, ownSettings), midi = useMidi(showSettings, report)
  // Live-signal visualization mode. Off by default so the spectrum isn't polled/
  // rendered at ~24 Hz unless the user wants it. Persisted across reloads.
  const [viz, setVizState] = useState<'off' | 'wave' | 'bars'>(() => {
    const v = stored('vsc.viz')
    return v === 'wave' || v === 'bars' ? v : 'off'
  })
  const setViz = (v: 'off' | 'wave' | 'bars') => { setVizState(v); store('vsc.viz', v) }
  const [presets, setPresets] = useState<string[]>([])
  const [presetError, setPresetError] = useState('')
  // Presets also hold routing and the microphone EQ, but nobody expects that of a headphone.
  const [presetAll, setPresetAllState] = useState(() => stored('vsc.presetAll') === '1')
  const setPresetAll = (on: boolean) => { setPresetAllState(on); store('vsc.presetAll', on ? '1' : '') }
  const [activePreset, setActivePreset] = useState('')   // label of the loaded preset/headphone, per device
  const lastProfileDevice = useRef('')
  const lastListening = useRef('')
  const [speakers, setSpeakers] = useState(storedLoudspeakers)
  const [speakerMsg, setSpeakerMsg] = useState('')
  const [speakerBusy, setSpeakerBusy] = useState(false)
  // AutoEq headphone catalog (fetched static asset, refreshable from GitHub).
  const [catalog, setCatalog] = useState(EMPTY_CATALOG)
  const [hpFilter, setHpFilter] = useState('')
  const [updating, setUpdating] = useState(false)
  const [updateMsg, setUpdateMsg] = useState('')
  const lib = useLibrary()
  // Measurements to use in the view EQ at once, and what it does before the sound goes elsewhere.
  const settle = useRef<(() => void) | null>(null)
  const toUse = useRef<{ out?: string; room?: string } | null>(null)
  // The view Loudspeakers: set up by hand, or from a measurement of all of them, and which one.
  const [setupFrom, setSetupFrom] = useState<{ tab: 'edit' | 'measured'; name: string | null }>({ tab: 'edit', name: null })
  const [bypassOut, setBypassOut] = useState(false)   // transient A/B, per side
  const [bypassIn, setBypassIn] = useState(false)
  const nextId = useRef(1)
  const postTimer = useRef<number | null>(null)
  const pending = useRef<Partial<Record<Stage, Record<string, unknown>>>>({})
  const flight = useRef<Promise<void>>(Promise.resolve())
  // Undo stack of whole-rack snapshots. A continuous gesture (e.g. dragging a
  // point) collapses into one step: we only checkpoint when a change begins
  // more than COALESCE_MS after the previous one.
  const historyOut = useRef<Snapshot[]>([])
  const historyIn = useRef<Rack[]>([])
  const lastChange = useRef(0)
  const [canUndoOut, setCanUndoOut] = useState(false)
  const [canUndoIn, setCanUndoIn] = useState(false)
  const COALESCE_MS = 350
  const undoRef = useRef<() => void>(() => {})

  // Current-side views of the per-side state + endpoint URLs. Functions below
  // operate through these so one code path serves both the output and input EQ.
  const at: Stage = side === 'in' ? 'in' : part === 'room' && !phones ? 'room' : 'out'
  const { rack, setRack, bypass } = {
    in: { rack: rackIn, setRack: setRackIn, bypass: bypassIn },
    out: { rack: rackOut, setRack: setRackOut, bypass: bypassOut },
    room: { rack: rackRoom, setRack: setRackRoom, bypass: !room.on },
  }[at]
  const canUndo = side === 'in' ? canUndoIn : canUndoOut
  const live = useRef({ out: rackOut, label: activePreset, room: rackRoom, roomLabel: room.label, now: listening.now, in: rackIn })   // for what comes in later
  live.current = { out: rackOut, label: activePreset, room: rackRoom, roomLabel: room.label, now: listening.now, in: rackIn }
  const elsewhere = useRef({ out: 0, in: 0 })            // when another device changed something last
  const remember = (which: 'out' | 'in' = side) => {
    if (which === 'in') { historyIn.current = [...historyIn.current.slice(-119), live.current.in]; setCanUndoIn(true) }
    else { const { now: _, in: __, ...s } = live.current; historyOut.current = [...historyOut.current.slice(-119), s]; setCanUndoOut(true) }
    lastChange.current = 0; elsewhere.current[which] = 0
  }
  const numCh = side === 'in' ? numChannelsIn : numChannels
  useEffect(() => { if (numCh > 0 && active >= numCh) { setActive(-1); setShowOut(tabDefaults(-1)) } }, [numCh])   // that channel is gone

  // Every change is a step for Undo. The output has its own list, together with the loudspeakers (setup.step).
  const micSteps = useSteps()
  const routingOut = useRouting('routing', report, (what, back) => setup.step(what, back)), routingIn = useRouting('routingIn', report, micSteps.add)
  const { state: routing, stepTo: routeTo } = side === 'in' ? routingIn : routingOut
  const stepRouting = (c: RoutingConfig) => {
    if (!routing) return
    const at = (a: { gain: number; phase: boolean }[], b: typeof a) => a.findIndex((x, i) => x !== b[i])
    const what = c.matrix !== routing.matrix ? `wire ${Date.now()}` : c.inputs !== routing.inputs ? `input ${at(c.inputs, routing.inputs)}` : c.outputs !== routing.outputs ? `output ${at(c.outputs, routing.outputs)}` : 'master'
    routeTo(what, c)
  }

  const conv = (arr: ServerBand[] = []): Band[] => arr.map((b) => ({
    id: nextId.current++, type: intToType(b.type), frequency: b.frequency,
    gainDb: b.gainDb, q: b.q, enabled: b.enabled,
    lfoOn: b.lfoOn ?? false, lfoRateHz: b.lfoRateHz ?? 1, lfoDepth: b.lfoDepth ?? 0.5,
    lfoShape: intToLfoShape(b.lfoShape ?? 0),
  }))
  const rackFrom = (d: RackData): Rack => ({ global: conv(d.global), channels: (d.channels ?? []).map(conv), trimDb: d.trimDb ?? 0 })
  // Says whether this is the EQ of another mode or output than the one shown. Then the steps for Undo are gone.
  const arrive = (place?: string) => {
    const moved = !!place && !!whose.place && place !== whose.place
    if (place) whose.place = place
    if (moved) { historyOut.current = []; setCanUndoOut(false); lastChange.current = 0; elsewhere.current.out = 0 }
    return moved
  }
  const applyOut = (d: RackData) => {
    arrive(d.place)
    setRackOut(rackFrom(d)); if (d.numChannels) setNumChannels(d.numChannels)
    if (d.on !== undefined) setBypassOut(!d.on)
    historyOut.current = []; setCanUndoOut(false); lastChange.current = 0
    if (!d.room) return
    setRackRoom(rackFrom(d.room)); setRoom({ on: d.room.on !== false, label: d.room.label ?? '' })
  }
  const applyIn = (d: RackData) => {
    setRackIn(rackFrom(d)); if (d.numChannels != null) setNumChannelsIn(d.numChannels)
    historyIn.current = []; setCanUndoIn(false); lastChange.current = 0
  }
  // Another device changed it. One step for Undo, too, however long it was dragged there.
  const [takenOver, setTakenOver] = useState(0)
  const fromElsewhere = (which: 'out' | 'in') => {
    const t = Date.now(), before = elsewhere.current[which]
    if (t - before > 1000) remember(which)
    elsewhere.current[which] = t; lastChange.current = 0
  }
  type SoundNews = RackData & { bypass?: boolean; preset?: string }
  useNews<SoundNews>('sound', '/api/eq', own, (d) => {
    const { out, label, room: was, roomLabel } = live.current, next = rackLike(out, rackFrom(d)), nextRoom = d.room ? rackLike(was, rackFrom(d.room)) : was
    const name = d.preset ?? '', roomName = d.room?.label ?? roomLabel
    if (d.place === '') return                                       // the output is just changing. There will be more news
    const moved = arrive(d.place)
    if (next !== out || nextRoom !== was || name !== label || roomName !== roomLabel) {
      if (!moved) fromElsewhere('out')
      setTakenOver((n) => n + 1)
      setRackOut(next); setRackRoom(nextRoom); setActivePreset(name)
    }
    if (d.numChannels) setNumChannels(d.numChannels)
    setBypassOut(d.bypass ?? d.on === false)
    if (d.room) setRoom(keep({ on: d.room.on !== false, label: roomName }))
  })
  useNews<SoundNews>('mic', '/api/eq/in', own, (d) => {
    const next = rackLike(live.current.in, rackFrom(d))
    if (next !== live.current.in) { fromElsewhere('in'); setRackIn(next) }
    if (d.numChannels != null) setNumChannelsIn(d.numChannels)
    setBypassIn(!!d.bypass)
  })
  useNews<{ presets?: string[] }>('presets', '/api/presets', own, (d) => setPresets(keep(d.presets ?? [])))
  useNews<Remote & { ducking?: Rules }>('settings', '/api/settings', ownSettings, (d) => { dev.setRemote(keep<Remote>(d)); if (d.ducking) apps.setDucking(keep(d.ducking)) })
  useMarks(loaded)

  // With a subwoofer or more than two loudspeakers: the signals, and the channels they
  // play on. That can also change in another window, so the heartbeat below looks, too.
  const [bus, setBus] = useState<Bus>([]), [outs, setOuts] = useState<Out[]>([]), lastBus = useRef<string | null>(null)
  const takeBus = (b: Bus = [], o: Out[] = []) => {
    const s = JSON.stringify([b, o]), was = lastBus.current
    if (s === was) return
    lastBus.current = s; setBus(b); setOuts(o)
    if (was === null) return
    get('/api/eq').then((d) => { if (d.numChannels) setNumChannels(d.numChannels) }).catch(() => {})
    routingOut.load()
  }
  const setup = useSpeakerSetup(!phones && view !== 'apps' && view !== 'mic', `${output} ${listening.now}`, takeBus)
  const source = useSource(view === 'routing' || view === 'speakers', `${output} ${listening.now}`, (what, back) => setup.step(what, back))

  const loadEq = () => get('/api/eq').then((d) => { applyOut(d); setBypassOut(d.bypass ?? d.on === false); return d })
  const loadIn = () => { get('/api/eq/in').then((d) => { applyIn(d); setBypassIn(!!d.bypass) }).catch(() => {}); routingIn.load() }
  const loadAll = () => {
    loadIn(); routingOut.load()
    get('/api/presets').then((d) => setPresets(d.presets ?? [])).catch(() => {})
    dev.load().then((d) => { if (d.ducking) apps.setDucking(d.ducking) }).catch(() => {})
    return loadEq().then((d) => setActivePreset(d.preset ?? ''))
  }
  useEffect(() => { loadAll().then(() => setConnected(true)).catch(() => setConnected(false)).finally(() => setLoaded(true)) }, [])

  // 2 MB, so only for those who look into it.
  const database = phones && view === 'eq' && part === 'device' && tabOf.device === 'database'
  const [catalogMissing, setCatalogMissing] = useState(false)
  useEffect(() => { if (database && !catalog.models.length) loadCatalog().then((c) => { setCatalog(c); setCatalogMissing(!c.models.length) }) }, [database])

  // The active output and its preset. When the device changes (headphones plugged
  // in, say, and auto-profiles swaps the EQ), curve and name both follow. This
  // poll is also the heartbeat behind the connection state, so it needs to see
  // failures.
  type Profile = { device?: string; preset?: string; listening?: ListeningState; bus?: Bus; outs?: Out[] }
  const takeProfile = (d: Profile) => {
    const dev = d.device ?? '', now = d.listening ? inUse(d.listening) : ''
    if (d.listening) setListening(keep({ ...NOTHING, ...d.listening }))
    if ((lastProfileDevice.current && dev !== lastProfileDevice.current) || (lastListening.current && now !== lastListening.current)) {
      loadEq().then((x) => setActivePreset(x.preset ?? d.preset ?? '')).catch(() => {}); routingOut.load()
      get('/api/output-devices').then((o) => setOutput(o.current ?? '')).catch(() => {})
    }
    lastProfileDevice.current = dev
    lastListening.current = now
    takeBus(d.bus, d.outs)
  }
  useNews<Profile>('output', '/api/output-profile', own, takeProfile)
  useEffect(() => {
    let alive = true, lost = false
    const pull = () => { const { n } = own; return get<Profile>('/api/output-profile').then((d) => {
      if (!alive) return
      setConnected(true)
      // It was started again, and may have come up with something else.
      if (lost) { lost = false; setProblem(''); setup.reset(); loadAll().catch(() => {}); lib.refresh().catch(() => {}) }
      takeProfile(d)
      if (!hasMark('sound') && n === own.n && own.rests) setActivePreset(d.preset ?? '')
    }).catch((x) => { if (alive) { lost = true; setConnected(false); setUnpaired((x as Error).message === NOT_PAIRED) } }) }
    pull()
    const h = window.setInterval(pull, 1500)
    return () => { alive = false; window.clearInterval(h) }
  }, [])

  // ⌘Z takes back the last change of what is shown, "B" switches it off and on to compare. Not
  // while typing in a field; a switch or slider that was just used is none.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.target as Element | null)?.matches?.('input:not([type=range], [type=checkbox]), select, textarea')) return
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undoRef.current(); return }
      if (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); bypassRef.current() }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  const bands = active < 0 ? rack.global : (rack.channels[active] ?? [])

  // Changes go out every 40 ms while something is dragged, the next ones after the answer to the
  // last, so that they arrive in order. Both output stages go in one request, so that no level in
  // between is heard.
  const flush = (leaving = false) => {
    if (postTimer.current) window.clearTimeout(postTimer.current)
    postTimer.current = null
    const p = pending.current; pending.current = {}
    const jobs: [string, unknown][] = []
    if (p.out) jobs.push(['/api/eq', p.room ? { ...p.out, room: p.room } : p.out])
    else if (p.room) jobs.push(['/api/eq/room', p.room])
    if (p.in) jobs.push(['/api/eq/in', p.in])
    if (!jobs.length) return flight.current
    const out = () => Promise.all(jobs.map(([url, body]) => send(url, body, QUICKLY)))
    return flight.current = own.run((leaving || !own.sending ? out() : flight.current.then(out))
      .then((d) => { setConnected(true); const e = d.find((x) => x.error); if (e) report(e.error); if (d.some((x) => x.outdated)) loadEq().then((x) => setActivePreset(x.preset ?? '')).catch(() => {}) }).catch(() => setConnected(false)))
  }
  const flushNow = useStable(() => { if (postTimer.current) flush(true) })
  const tick = useStable(() => { if (own.sending) postTimer.current = window.setTimeout(tick, 10); else flush() })
  useEffect(() => { window.addEventListener('pagehide', flushNow); return () => window.removeEventListener('pagehide', flushNow) }, [])
  // Without `on` the switch of the stage stays as it is.
  const post = (to: Stage, next: Rack, label = '', on?: boolean) => {
    const body = { global: next.global.map(toServer), channels: next.channels.map((c) => c.map(toServer)) }
    own.touch()
    if (to === 'out') { setActivePreset(label); if (on !== undefined) setBypassOut(!on) }
    if (to === 'room') setRoom({ on: on ??= room.on, label })
    on ??= pending.current[to]?.on as boolean | undefined
    pending.current[to] = to === 'in' ? body : { ...body, ...placed(), trimDb: next.trimDb ?? 0, label, ...(on === undefined ? {} : { on }) }
    postTimer.current ??= window.setTimeout(tick, 40)
  }
  // A change by hand keeps the name of what was changed.
  const postEdit = (next: Rack) => {
    const label = baseOf(at === 'room' ? room.label : activePreset)
    post(at, next, !label || label === NONE || label === NO_ROOM || !count(next) ? '' : label + CHANGED)
  }

  const pushSection = (target: number, nextBands: Band[]) => {
    const now = Date.now()   // checkpoint the pre-change rack once per gesture
    if (now - lastChange.current > COALESCE_MS) remember()
    lastChange.current = now

    let next: Rack
    if (target < 0) {
      next = { ...rack, global: nextBands }
    } else {
      const channels = rack.channels.slice()
      while (channels.length <= target) channels.push([])
      channels[target] = nextBands
      next = { ...rack, channels }
    }
    setRack(next)
    postEdit(next)
  }
  const push = (nextBands: Band[]) => pushSection(active, nextBands)

  const undo = () => {
    lastChange.current = 0
    let was = rack, prev: Rack | undefined
    if (side === 'in') {
      prev = historyIn.current.pop(); setCanUndoIn(historyIn.current.length > 0)
      if (!prev) return
      setRackIn(prev); post('in', prev)
    } else {
      const s = historyOut.current.pop(); setCanUndoOut(historyOut.current.length > 0)
      if (!s) return
      const out = !same(s.out, rackOut) || s.label !== activePreset, inRoom = !same(s.room, rackRoom) || s.roomLabel !== room.label
      if (out) { setRackOut(s.out); post('out', s.out, s.label) }
      if (inRoom) { setRackRoom(s.room); post('room', s.room, s.roomLabel) }
      const show = at === 'room' ? inRoom || !out : inRoom && !out
      was = show ? rackRoom : rackOut; prev = show ? s.room : s.out
      if (show !== (at === 'room')) showPart(show ? 'room' : 'device')
    }
    // Bring the section that changed into view so the revert is visible.
    const eq = (a: Band[], b: Band[]) => JSON.stringify(a) === JSON.stringify(b)
    let changed = active
    if (!eq(prev.global, was.global)) changed = -1
    else {
      const n = Math.max(prev.channels.length, was.channels.length)
      for (let i = 0; i < n; i++)
        if (!eq(prev.channels[i] ?? [], was.channels[i] ?? [])) { changed = i; break }
    }
    setActive(changed)
    const sec = changed < 0 ? prev.global : (prev.channels[changed] ?? [])
    setSelectedId(sec.some((b) => b.id === selectedId) ? selectedId : (sec[0]?.id ?? null))
  }
  // Only what is shown: what a step did somewhere else would go unnoticed.
  undoRef.current = midi.assigning ? midi.undo : pluginOpen ? () => plugins.undo(pluginOpen) : view === 'speakers' || view === 'routing' ? setup.undo
    : view === 'mic' && micPart === 'routing' ? micSteps.undo : view === 'eq' || view === 'mic' ? undo : () => {}

  const patchBand = (id: number, patch: Partial<Band>) =>
    push(bands.map((b) => (b.id === id ? { ...b, ...patch } : b)))
  const addBand = (frequency = 1000, gainDb = 0) => {
    const b: Band = { id: nextId.current++, type: 'peaking', frequency, gainDb, q: 1, enabled: true,
      lfoOn: false, lfoRateHz: 1, lfoDepth: 0.5, lfoShape: 'sine' }
    push([...bands, b]); setSelectedId(b.id)
  }
  const removeBand = (id: number) => {
    push(bands.filter((b) => b.id !== id)); if (selectedId === id) setSelectedId(null)
  }
  const setBypass = (on: boolean, which: Stage) => (which === 'in' ? setBypassIn(on) : which === 'out' ? setBypassOut(on) : setRoom((r) => ({ ...r, on: !on })))
  const bypassed = { in: bypassIn, out: bypassOut, room: !room.on }
  const toggleBypass = (on?: boolean, which: Stage = at) => {
    on ??= !bypassed[which]
    setBypass(on, which)
    own.run(send({ in: '/api/eq/in/bypass', out: '/api/eq/bypass', room: '/api/eq/room/bypass' }[which], which === 'in' ? { on } : { on, ...placed() }))
      .then((d) => { if (d.error) report(d.error); else setBypass(!!d.bypass, which) }, (x) => { setBypass(!on, which); report(x) })
  }
  const bypassRef = useRef(() => {}); bypassRef.current = () => {
    if (pluginOpen) plugins.setOn(pluginOpen, !plugins.state[pluginOpen].on)
    else if (view === 'eq' || view === 'mic') toggleBypass()
    else if (view === 'speakers' && listening.now === 'multichannel') setup.change({ upmix: !setup.state?.upmix })
  }

  const switchSection = (a: number) => {
    setActive(a)
    const b = a < 0 ? rack.global : (rack.channels[a] ?? [])
    setSelectedId(b[0]?.id ?? null); setShowOut(tabDefaults(a))
  }

  // Room filters are mostly separate for left and right: show where some are.
  const setPart = (to: Part) => {
    const next = to === 'room' ? rackRoom : rackOut, a = to === 'room' && !next.global.length && next.channels[0]?.length ? 0 : -1
    showPart(to); setActive(a); setShowOut(tabDefaults(a)); setSelectedId((a < 0 ? next.global : next.channels[a])[0]?.id ?? null)
    if (to === 'room') setTabOf((t) => ({ ...t, room: t.room ?? (count(rackRoom) && t.device !== 'measured' ? 'edit' : 'measured') }))
  }
  const tab: Tab = part === 'room' ? tabOf.room ?? 'edit' : phones && tabOf.device === 'measured' ? 'edit' : tabOf.device
  const setTab = (t: Tab, of: Part = part) => setTabOf((o) => ({ ...o, [of === 'room' ? 'room' : 'device']: t }))
  const setView = (v: View) => {
    if ((v === 'mic') !== (view === 'mic')) { setActive(-1); setShowOut(tabDefaults(-1)); setSelectedId(null) }
    showView(v)
    if (v === 'routing') routingOut.load()
    if (v === 'mic') routingIn.load()
  }

  // Headphones have no room stage. This can also be changed from another window.
  useEffect(() => {
    if (!phones || part !== 'room') return
    showPart('device'); setActive(-1); setShowOut(tabDefaults(-1)); setSelectedId(null)
  }, [phones, part])

  // The name it got, or null. Some characters cannot be in a file name.
  const savePreset = async (typed: string): Promise<string | null> => {
    const name = typed.replace(/["#@,;:<>*^|?\\/]/g, '').trim(); if (!name) return null
    await flush()
    const d = await own.run(send('/api/presets/save', { name })).catch(() => null)
    if (!d || d.error) return null
    setPresets(d.presets ?? [])
    if (!TAIL.test(activePreset)) post('out', rackOut, name)       // a measured one keeps the link to its measurement
    return name
  }

  // The pair of channels that plays now (its first one), 0 for all of them.
  const here = listening[listening.now], pair = here.device === output ? here.channel ?? 0 : 0
  const playsOn = `${dev.devices.find((d) => d.uid === output)?.name ?? ''}${pair ? ` ${pair}/${pair + 1}` : ''}`

  // Changes output, channels, EQ and name in one go. With `to`: only says where it
  // plays. Returns the EQ that is in use then, or null if it did not work.
  const listen = async (mode: Listening, to: { device?: string; channel?: number; recall?: boolean } = {}): Promise<Rack | null> => {
    settle.current?.()
    await flush()                                                   // belongs to what is in use now
    setProblem(''); setSwitching(true)
    try {
      const d = await own.run(send('/api/listening', { mode, ...to }))
      if (d.listening) { setListening({ ...NOTHING, ...d.listening }); lastListening.current = inUse(d.listening) }
      if (d.error) { report(d.error); return null }
      if (d.device !== undefined) { setOutput(d.device); lastProfileDevice.current = d.device }
      setActivePreset(d.preset ?? '')
      routingOut.load()                                             // it may have fewer or more channels now
      if (!d.eq) return rackOut
      applyOut(d.eq)
      return rackFrom(d.eq)
    } catch (x) { report(x); return null } finally { setSwitching(false) }
  }

  // You hear what you choose: loading turns the stage on.
  const bandsOf = (f: AutoEqFilter[]) => modelToBands({ f } as AutoEqModel, () => nextId.current++)
  const trim = (v: number) => Math.max(-24, Math.min(0, v))
  const putRack = (next: Rack, label: string, on?: boolean) => { setRackOut(next); post('out', next, label, on); setSelectedId(next.global[0]?.id ?? null) }
  const putRoom = (next: Rack, label: string, on = true) => { setRackRoom(next); post('room', next, label, on) }
  // Filters of single channels stay when another correction is loaded, unless they came from a measurement of many loudspeakers.
  const apart = () => (measuredWith(baseOf(activePreset), lib.items)?.item.info.who.length ? [] : live.current.out.channels)
  const applyCorrection = (m: AutoEqModel) => {
    remember()
    putRack({ ...live.current.out, channels: apart(), global: bandsOf(m.f), trimDb: trim(m.pre) }, modelLabel(m), true)
    setActive(-1); setShowOut(tabDefaults(-1))
  }

  // For comparing by ear: what plays is replaced at once, in one stage or both.
  type Filters<T> = { filters: T; channels?: AutoEqFilter[][]; trimDb: number; label: string; on?: boolean }
  const swapCorrection = (to: { out?: Filters<AutoEqFilter[]>; room?: Filters<AutoEqFilter[][]> }, step: boolean) => {
    if (step) remember()
    if (to.out) putRack({ ...rackOut, channels: to.out.channels?.map(bandsOf) ?? apart(), global: bandsOf(to.out.filters), trimDb: trim(to.out.trimDb) }, to.out.label, to.out.on ?? true)
    if (to.room) {                                                  // one list: for all channels
      const lists = to.room.filters.map(bandsOf), one = lists.length < 2
      putRoom({ global: one ? lists[0] ?? [] : [], channels: one ? [] : lists, trimDb: trim(to.room.trimDb) }, to.room.label, to.room.on ?? true)
    }
  }

  // Takes the correction out of a stage. Undo brings it back.
  const clearStage = (which: 'out' | 'room') => {
    remember(); setActive(-1)
    if (which === 'out') putRack({ global: [], channels: [], trimDb: 0 }, '', true)
    else putRoom({ global: [], channels: [], trimDb: 0 }, '')
  }
  // What plays is known by the name of its measurement.
  const renamed = (from: string, to: string) => {
    const by = (label: string) => measuredWith(baseOf(label), [{ name: from }] as typeof lib.items) ? to + label.slice(from.length) : null
    const a = by(activePreset), b = by(room.label)
    if (a) post('out', rackOut, a)
    if (b) post('room', rackRoom, b)
  }

  const loadSpeakers = () => {
    setSpeakerBusy(true); setSpeakerMsg('Loading…')
    fetchLoudspeakers().then((l) => { setSpeakers(l); setSpeakerMsg('') })
      .catch((e) => setSpeakerMsg(`Not loaded: ${e.message}`)).finally(() => setSpeakerBusy(false))
  }
  // Resolves to true once the correction is in use.
  const applySpeaker = async (s: Loudspeaker) => {
    setSpeakerBusy(true); setSpeakerMsg(`Loading ${s.n}…`)
    try {
      const m = await fetchLoudspeaker(s)
      if (live.current.now === 'headphones') throw new Error('Not loaded, because you switched to the headphones.')
      applyCorrection(m); setSpeakerMsg(''); return true
    }
    catch (e) { setSpeakerMsg((e as Error).message); return false } finally { setSpeakerBusy(false) }
  }

  const loadPreset = async (name: string) => {
    await flush()
    setPresetError('')
    const all = presetAll
    const d = await own.run(send('/api/presets/load', all ? { name } : { name, only: 'eq' })).catch(() => null)
    if (!d || d.error) { setPresetError(`“${name}” could not be loaded.`); return }
    remember('out')
    const next = rackFrom(d.eq ?? d)
    setRackOut(next); setBypassOut(false); setActivePreset(name)
    setActive(-1); setShowOut(tabDefaults(-1)); setSelectedId(next.global[0]?.id ?? null)
    if (!all) return
    if (d.routing) routingOut.take(d.routing)
    setup.forget(); micSteps.forget()                                // their steps would bring back parts of what was before
    loadIn()
  }

  const doUpdateCatalog = () => {
    setUpdating(true); setUpdateMsg('Updating…')
    updateCatalog((done, total) => setUpdateMsg(`Updating… ${Math.floor((100 * done) / total)} %`))
      .then((c) => { setCatalog(c); setCatalogMissing(false); setUpdateMsg(`Up to date: ${c.models.length} headphones`) })
      .catch((e) => setUpdateMsg(`Not updated: ${e.message}`))
      .finally(() => setUpdating(false))
  }
  const deletePreset = (name: string) => {
    if (!name) return
    send('/api/presets/delete', { name }).then((d) => { if (d.error) report(d.error); else setPresets(d.presets ?? []) }, report)
  }

  // Turning the headroom of a correction off (or back on with undo).
  const removeTrim = () => {
    remember()
    const next = { ...rack, trimDb: 0 }
    setRack(next); postEdit(next)
  }

  return {
    ...dev, ...apps,
    midi, showSetup, setShowSetup, loaded, side, rackOut, rackIn, numChannels, active, setActive, selectedId, setSelectedId: useStable(setSelectedId), showOut, setShowOut,
    connected, unpaired, problem, setProblem, showSettings, setShowSettings, viz, setViz, presets, presetError, presetAll, setPresetAll, activePreset, catalog, catalogMissing, hpFilter, setHpFilter, updating, updateMsg, view, setView,
    rack, bypass, canUndo, routing, numCh, routeTo, stepRouting, micSteps, takenOver, bands, undo, patchBand: useStable(patchBand), addBand: useStable(addBand), removeBand: useStable(removeBand),
    plugins, micPart, setMicPart, lib, setupFrom, setSetupFrom, part, setPart, tab, setTab, toUse, settle, bypassed, clearStage, renamed,
    pair, playsOn, at, rackRoom, room, bus, outs, setup, source, phones,
    toggleBypass, switchSection, savePreset, applyCorrection, swapCorrection, listening, listen, speakers, speakerMsg, speakerBusy, loadSpeakers, applySpeaker, loadPreset, doUpdateCatalog, deletePreset, removeTrim,
  }
}
export type Engine = ReturnType<typeof useEngine>
