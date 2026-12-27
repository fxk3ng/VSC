import { useEffect, useRef, useState } from 'react'
import { RoutingConfig } from './RoutingView'
import { keep, usePoll, useStable } from './usePoll'
import { Band, intToLfoShape, intToType, lfoShapeToInt, typeToInt } from './dsp'
import { AutoEqFilter, AutoEqModel, EMPTY_CATALOG, loadCatalog, modelLabel, modelToBands, updateCatalog } from './autoeq'
import { baseOf, CHANGED, measuredWith, NO_ROOM, NONE, TAIL, useLibrary } from './library'
import { usePlugins } from './usePlugins'
import { Bus, Out, useSpeakerSetup } from './speakerSetup'
import { fetchLoudspeaker, fetchLoudspeakers, Loudspeaker, storedLoudspeakers } from './loudspeakers'

// Everything the UI knows about the engine: state, polling and commands. The
// views only draw it.

export type InputDevice = { name: string; uid: string; inputChannels: number }
export type Device = { name: string; uid: string; channels: number; isAggregate: boolean; channelNames?: string[] }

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

export type Monitor = { mono: boolean; dim: boolean; mute: boolean }
export type Feedback = { enabled: boolean; active: boolean; frequency: number; reductionDb: number }
export type Ducking = { enabled: boolean; db: number; attackMs: number; releaseMs: number; triggers: string[]; exempt?: string[] }
// Ducking: while a master plays, the slaves get quieter. 'none' is left alone.
export type Role = 'master' | 'slave' | 'none'
export type AppEntry = { id: number; pid: number; name: string; bundleId: string; icon: string; gain: number; inUse?: boolean   // inUse: it plays, or did in the last minutes
                  transport: 'full' | 'playpause' | 'setup' | 'extension' | 'mediakey' | 'none' }
export type TabMeta = { title: string; artist: string; album: string; art: string }
export type BrowserTab = { id: number; title: string; url: string; icon: string; audible: boolean
                    muted: boolean; playing: boolean; volume: number; inUse?: boolean; meta?: TabMeta | null; role?: Role }   // role: only if it differs from the browser's
export type Browser = { browser: string; tabs: BrowserTab[]; current?: boolean; roles?: boolean }   // of its plugin: the newest one; can duck
export type NowPlaying = { id: number; title: string; artist: string; album: string; art: string
                    kind: string; playing: boolean; sampleRate: number; bitRate: number
                    duration: number; position: number }
export type RackData = { global?: ServerBand[]; channels?: ServerBand[][]; numChannels?: number; trimDb?: number; on?: boolean; room?: RackData & { on?: boolean; label?: string } }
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

type Mixer = { available: boolean; accessibility: boolean; apps: AppEntry[]; loaded: boolean }

// Live levels of apps ("<id>") and tabs ("<browser>:<id>"). null: it plays, but nobody
// knows how loud. The meters draw them directly, without React.
export const levels = { now: {} as Record<string, number | null>, listeners: new Set<() => void>() }

// While a fader is dragged the UI shows its own value; drop it once the engine
// reports the same.
const settled = (own: Record<number, number>, reported: (readonly [number, number])[]) => {
  const done = reported.filter(([id, v]) => id in own && Math.abs(own[id] - v) < 0.01)
  if (!done.length) return own
  const next = { ...own }
  for (const [id] of done) delete next[id]
  return next
}

export function useEngine() {
  const [showSetup, setShowSetup] = useState(false)
  const [loaded, setLoaded] = useState(false)   // the first EQ answer is in, or failed
  const [listening, setListening] = useState<ListeningState>(NOTHING), phones = listening.now === 'headphones'
  // What headphones have no use for is not there with them.
  const [wanted, showView] = useState<View>('eq'), view: View = phones && (wanted === 'speakers' || wanted === 'measure') ? 'eq' : wanted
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
  const [devices, setDevices] = useState<Device[]>([])
  const [output, setOutput] = useState('')
  const [switching, setSwitching] = useState(false)
  // Input-processing engine (physical mic -> input EQ/mix -> VSC). '' = off.
  const [inputDevices, setInputDevices] = useState<InputDevice[]>([])
  const [inputUid, setInputUid] = useState('')
  const [inputSwitching, setInputSwitching] = useState(false)
  // Audio format (sample rate + buffer size) + a collapsible settings panel.
  const [audio, setAudio] = useState<{ sampleRate: number; bufferSize: number; sampleRates: number[]; bufferSizes: number[] }>({ sampleRate: 0, bufferSize: 0, sampleRates: [], bufferSizes: [] })
  const [showSettings, setShowSettings] = useState(false)
  const [remote, setRemote] = useState<{ remote: boolean; ip: string; port: number; urls: string[]; local?: boolean; notice?: string; version?: string; autoProfiles?: boolean }>({ remote: false, ip: '', port: 8777, urls: [], autoProfiles: true })
  const [monitor, setMonitor] = useState<Monitor>({ mono: false, dim: false, mute: false })
  const [feedback, setFeedback] = useState<Feedback>({ enabled: true, active: false, frequency: 0, reductionDb: 0 })
  const [mic, setMic] = useState<{ on: boolean; blocked: boolean[] }>({ on: false, blocked: [] })
  const [ducking, setDucking] = useState<Ducking>({ enabled: false, db: 20, attackMs: 80, releaseMs: 400, triggers: [] })
  // Scenes: one-tap recall of per-app gains + ducking.
  const [scenes, setScenes] = useState<string[]>([])
  const [activeScene, setActiveScene] = useState('')
  const [sceneName, setSceneName] = useState('')
  // Live-signal visualization mode. Off by default so the spectrum isn't polled/
  // rendered at ~24 Hz unless the user wants it. Persisted across reloads.
  const [viz, setVizState] = useState<'off' | 'wave' | 'bars'>(() => {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem('vsc.viz') : null
    return v === 'wave' || v === 'bars' ? v : 'off'
  })
  const setViz = (v: 'off' | 'wave' | 'bars') => { setVizState(v); try { localStorage.setItem('vsc.viz', v) } catch { /* ignore */ } }
  const [presets, setPresets] = useState<string[]>([])
  const [presetError, setPresetError] = useState('')
  // Presets also hold routing and the microphone EQ, but nobody expects that of a headphone.
  const [presetAll, setPresetAllState] = useState(() => { try { return localStorage.getItem('vsc.presetAll') === '1' } catch { return false } })
  const setPresetAll = (on: boolean) => { setPresetAllState(on); try { localStorage.setItem('vsc.presetAll', on ? '1' : '') } catch { /* asked again next time */ } }
  const [activePreset, setActivePreset] = useState('')   // label of the loaded preset/headphone, per device
  const lastProfileDevice = useRef('')
  const lastListening = useRef('')
  const [listenError, setListenError] = useState('')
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
  // `transport`: 'full' = scriptable app (real per-app play/pause/skip),
  // 'playpause' = browser driven via injected JS (per-app, but no next/prev),
  // 'setup' = browser whose JS-from-Apple-Events bridge is off, 'mediakey' =
  // system media keys (hit the current "now playing" app, NOT necessarily this
  // one), 'none' = no transport path. The last two fall back to muting.
  const [appMixer, setAppMixer] = useState<Mixer>(
    { available: false, accessibility: false, apps: [], loaded: false })
  // Browser tabs, reported by the VSC extension. Per-tab volume can only happen
  // inside the browser — the OS sees one mixed stream per browser process.
  // No per-tab level: measuring one meant tapping the page's audio through
  // WebAudio, which cost a sampler in every playing page and still could not be
  // trusted, since browsers expose cross-origin media as silence.
  const [tabs, setTabs] = useState<Browser[]>([])
  // Which browsers have their tab list folded away. Keyed by browser, persisted:
  // a collapsed app that springs open on every reload is just noise.
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem('vsc.tabsCollapsed') || '{}') } catch { return {} }
  })
  const toggleCollapsed = (browser: string) => {
    setCollapsed((c) => {
      const n = { ...c, [browser]: !c[browser] }
      try { localStorage.setItem('vsc.tabsCollapsed', JSON.stringify(n)) } catch {}
      return n
    })
  }
  // What player apps are currently playing. Only apps with an AppleScript
  // dictionary can answer at all, and what they expose differs: Music gives real
  // format data, Spotify gives none. Web players are covered by `meta` on a tab.
  const [nowPlaying, setNowPlaying] = useState<NowPlaying[]>([])
  const [tabVolOverrides, setTabVolOverrides] = useState<Record<number, number>>({})
  const tabVolTimer = useRef<number | null>(null)
  const [gainOverrides, setGainOverrides] = useState<Record<number, number>>({})   // smooth dragging
  const appGainTimer = useRef<number | null>(null)
  const [bypassOut, setBypassOut] = useState(false)   // transient A/B, per side
  const [bypassIn, setBypassIn] = useState(false)
  const [routingOut, setRoutingOut] = useState<RoutingConfig | null>(null)
  const [routingIn, setRoutingIn] = useState<RoutingConfig | null>(null)
  const nextId = useRef(1)
  const postTimer = useRef<number | null>(null)
  const pending = useRef<Partial<Record<Stage, Record<string, unknown>>>>({})
  const eqSent = useRef({ n: 0, busy: 0 })            // so that an answer from before an EQ change is not taken for the news
  const routeTimer = useRef<number | null>(null)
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
  const live = useRef({ out: rackOut, label: activePreset, room: rackRoom, roomLabel: room.label, now: listening.now })   // for what comes in later
  live.current = { out: rackOut, label: activePreset, room: rackRoom, roomLabel: room.label, now: listening.now }
  const remember = () => {
    if (side === 'in') { historyIn.current = [...historyIn.current.slice(-119), rackIn]; setCanUndoIn(true) }
    else { const { now: _, ...s } = live.current; historyOut.current = [...historyOut.current.slice(-119), s]; setCanUndoOut(true) }
    lastChange.current = 0
  }
  const routing = side === 'in' ? routingIn : routingOut
  const setRoutingCur = side === 'in' ? setRoutingIn : setRoutingOut
  const numCh = side === 'in' ? numChannelsIn : numChannels
  useEffect(() => { if (numCh > 0 && active >= numCh) { setActive(-1); setShowOut(tabDefaults(-1)) } }, [numCh])   // that channel is gone
  const routingUrl = side === 'in' ? '/api/routing/in' : '/api/routing'

  const pushRouting = (c: RoutingConfig) => {
    setRoutingCur(c)
    if (routeTimer.current) window.clearTimeout(routeTimer.current)
    routeTimer.current = window.setTimeout(() => {
      fetch(routingUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) }).catch(() => {})
    }, 40)
  }

  const conv = (arr: ServerBand[] = []): Band[] => arr.map((b) => ({
    id: nextId.current++, type: intToType(b.type), frequency: b.frequency,
    gainDb: b.gainDb, q: b.q, enabled: b.enabled,
    lfoOn: b.lfoOn ?? false, lfoRateHz: b.lfoRateHz ?? 1, lfoDepth: b.lfoDepth ?? 0.5,
    lfoShape: intToLfoShape(b.lfoShape ?? 0),
  }))
  const rackFrom = (d: RackData): Rack => ({ global: conv(d.global), channels: (d.channels ?? []).map(conv), trimDb: d.trimDb ?? 0 })
  const applyOut = (d: RackData) => {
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

  // With a subwoofer or more than two loudspeakers: the signals, and the channels they
  // play on. That can also change in another window, so the heartbeat below looks, too.
  const [bus, setBus] = useState<Bus>([]), [outs, setOuts] = useState<Out[]>([]), lastBus = useRef<string | null>(null)
  const takeBus = (b: Bus = [], o: Out[] = []) => {
    const s = JSON.stringify([b, o]), was = lastBus.current
    if (s === was) return
    lastBus.current = s; setBus(b); setOuts(o)
    if (was === null) return
    fetch('/api/eq').then((r) => r.json()).then((d) => { if (d.numChannels) setNumChannels(d.numChannels) }).catch(() => {})
    loadRoutingOut()
  }
  const setup = useSpeakerSetup(!phones && view !== 'apps' && view !== 'mic', `${output} ${listening.now}`, takeBus)

  const loadRoutingOut = () => { fetch('/api/routing').then((r) => r.json()).then((d: RoutingConfig) => setRoutingOut(d)).catch(() => {}) }
  const loadEq = () => fetch('/api/eq').then((r) => r.json()).then((d) => { applyOut(d); setBypassOut(d.bypass ?? d.on === false); return d })
  useEffect(() => {
    loadEq().then((d) => { setActivePreset(d.preset ?? ''); setConnected(true) }).catch(() => setConnected(false)).finally(() => setLoaded(true))
    fetch('/api/eq/in').then((r) => r.json()).then((d) => { applyIn(d); setBypassIn(!!d.bypass) }).catch(() => {})
    fetch('/api/presets').then((r) => r.json()).then((d) => setPresets(d.presets ?? [])).catch(() => {})
    fetch('/api/audio-settings').then((r) => r.json()).then(setAudio).catch(() => {})
    fetch('/api/monitor').then((r) => r.json()).then(setMonitor).catch(() => {})
    fetch('/api/settings').then((r) => r.json()).then((d) => {
      setRemote(d)
      if (d.ducking) setDucking(d.ducking)
    }).catch(() => {})
    loadRoutingOut()
    fetch('/api/routing/in').then((r) => r.json()).then((d: RoutingConfig) => setRoutingIn(d)).catch(() => {})
    loadCatalog().then(setCatalog)
  }, [])

  // Quick, so that a howl warning appears promptly.
  usePoll<Feedback>('/api/feedback', 700, true, (d) => setFeedback(keep(d)))

  // The active output and its preset. When the device changes (headphones plugged
  // in, say, and auto-profiles swaps the EQ), curve and name both follow. This
  // poll is also the heartbeat behind the connection state, so it needs to see
  // failures.
  useEffect(() => {
    let alive = true
    const pull = () => { const { n } = eqSent.current, busy = eqSent.current.busy > 0 || postTimer.current !== null; return fetch('/api/output-profile').then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json() }).then((d) => {
      if (!alive) return
      setConnected(true)
      const dev = d.device ?? '', now = d.listening ? inUse(d.listening) : ''
      if (d.listening) setListening(keep({ ...NOTHING, ...d.listening }))
      if ((lastProfileDevice.current && dev !== lastProfileDevice.current) || (lastListening.current && now !== lastListening.current)) {
        loadEq().catch(() => {}); loadRoutingOut()
        fetch('/api/output-devices').then((r) => r.json()).then((o) => setOutput(o.current ?? '')).catch(() => {})
      }
      lastProfileDevice.current = dev
      lastListening.current = now
      takeBus(d.bus, d.outs)
      if (!busy && n === eqSent.current.n) setActivePreset(d.preset ?? '')
    }).catch(() => { if (alive) setConnected(false) }) }
    pull()
    const h = window.setInterval(pull, 1500)
    return () => { alive = false; window.clearInterval(h) }
  }, [])

  // Devices can come and go by themselves, so the pickers follow the engine.
  usePoll<{ devices?: Device[]; current?: string }>('/api/output-devices', 2000, !switching,
    (d) => { setDevices(keep(d.devices ?? [])); setOutput(d.current ?? '') })
  usePoll<{ devices?: InputDevice[]; current?: string }>('/api/input-devices', 2000, !switching && !inputSwitching,
    (d) => { setInputDevices(keep(d.devices ?? [])); setInputUid(d.current ?? '') })

  // The engine ends listening to the microphone by itself when a device changes.
  usePoll<{ on?: boolean; blocked?: boolean[] }>('/api/mic-monitor', 1000, showSettings || view === 'mic',
    (d) => setMic(keep({ on: !!d.on, blocked: d.blocked ?? [] })))

  // Scenes and which one is active: the mark goes away as soon as a fader moves.
  usePoll<{ scenes?: string[]; active?: string }>('/api/scenes', 1200, view === 'apps',
    (d) => { setScenes(keep(d.scenes ?? [])); setActiveScene(d.active ?? '') })

  // Slower than the mixer: each query costs Apple events.
  usePoll<{ apps?: NowPlaying[] }>('/api/now-playing', 1000, view === 'apps', (d) => setNowPlaying(keep(d.apps ?? [])))

  // Tabs reported by the browser extensions; quicker once there are any.
  const hasTabs = tabs.some((b) => b.tabs.length > 0)
  usePoll<{ browsers?: Browser[] }>('/api/browser/tabs', hasTabs ? 300 : 1000, view === 'apps', (d) => {
    const list = d.browsers ?? []
    setTabs(keep(list))
    setTabVolOverrides((o) => settled(o, list.flatMap((b) => b.tabs.map((t) => [t.id, t.volume] as const))))
  })

  usePoll<{ levels?: Record<string, number | null> }>('/api/app-mixer/levels', 40, view === 'apps', (d) => {
    levels.now = d.levels ?? {}
    for (const f of levels.listeners) f()
  })
  usePoll<{ available?: boolean; accessibility?: boolean; apps?: (AppEntry & { level: number })[] }>('/api/app-mixer',
    500, view === 'apps', (d) => {
      const apps = (d.apps ?? []).map(({ level: _, ...a }) => a)
      setAppMixer(keep<Mixer>({ available: !!d.available, accessibility: !!d.accessibility, apps, loaded: true }))
      setGainOverrides((o) => settled(o, apps.map((a) => [a.id, a.gain] as const)))
    })

  // Keyboard: ⌘Z/Ctrl+Z reverts the last EQ change; "B" toggles EQ bypass for a
  // quick A/B. Both skip while typing in a field; a switch or slider that was just used is none.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.target as Element | null)?.matches?.('input:not([type=range], [type=checkbox]), select, textarea')) return
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undoRef.current(); return }
      if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); bypassRef.current() }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  const bands = active < 0 ? rack.global : (rack.channels[active] ?? [])

  // Changes wait 40 ms for more of the same. Both output stages go in one request,
  // so that no level in between is heard.
  const flush = () => {
    if (postTimer.current) window.clearTimeout(postTimer.current)
    postTimer.current = null
    const p = pending.current; pending.current = {}
    const jobs: [string, unknown][] = []
    if (p.out) jobs.push(['/api/eq', p.room ? { ...p.out, room: p.room } : p.out])
    else if (p.room) jobs.push(['/api/eq/room', p.room])
    if (p.in) jobs.push(['/api/eq/in', p.in])
    eqSent.current.busy++
    return Promise.all(jobs.map(([url, body]) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })))
      .then(() => setConnected(true)).catch(() => setConnected(false)).finally(() => { eqSent.current.busy--; eqSent.current.n++ })
  }
  // Without `on` the switch of the stage stays as it is.
  const post = (to: Stage, next: Rack, label = '', on?: boolean) => {
    const body = { global: next.global.map(toServer), channels: next.channels.map((c) => c.map(toServer)) }
    if (to === 'out') { setActivePreset(label); eqSent.current.n++; if (on !== undefined) setBypassOut(!on) }
    if (to === 'room') setRoom({ on: on ??= room.on, label })
    on ??= pending.current[to]?.on as boolean | undefined
    pending.current[to] = to === 'in' ? body : { ...body, trimDb: next.trimDb ?? 0, label, ...(on === undefined ? {} : { on }) }
    if (postTimer.current) window.clearTimeout(postTimer.current)
    postTimer.current = window.setTimeout(flush, 40)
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
  undoRef.current = view === 'speakers' || (view === 'routing' && bus.length) ? setup.undo : pluginOpen ? () => plugins.undo(pluginOpen) : undo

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
    fetch({ in: '/api/eq/in/bypass', out: '/api/eq/bypass', room: '/api/eq/room/bypass' }[which], { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }) })
      .then((r) => r.json()).then((d) => setBypass(!!d.bypass, which)).catch(() => {})
  }
  const bypassRef = useRef(() => {}); bypassRef.current = () => (view === 'speakers' && listening.now === 'multichannel' ? setup.change({ upmix: !setup.state?.upmix }) : pluginOpen ? plugins.setOn(pluginOpen, !plugins.state[pluginOpen].on) : toggleBypass())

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
    if (v === 'routing' || v === 'mic') {
      const own = v === 'mic' ? '/api/routing/in' : '/api/routing'
      fetch(own).then((r) => r.json()).then(v === 'mic' ? setRoutingIn : setRoutingOut).catch(() => {})
    }
  }

  // Headphones have no room stage. This can also be changed from another window.
  useEffect(() => {
    if (!phones || part !== 'room') return
    showPart('device'); setActive(-1); setShowOut(tabDefaults(-1)); setSelectedId(null)
  }, [phones, part])

  // The name it got, or null. Some characters cannot be in a file name.
  const savePreset = async (typed: string): Promise<string | null> => {
    const name = typed.replace(/["#@,;:<>*^|?\\/]/g, '').trim(); if (!name) return null
    if (postTimer.current) await flush()
    const d = await fetch('/api/presets/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null)
    if (!d) return null
    setPresets(d.presets ?? [])
    if (!TAIL.test(activePreset)) post('out', rackOut, name)       // a measured one keeps the link to its measurement
    return name
  }

  // The pair of channels that plays now (its first one), 0 for all of them.
  const here = listening[listening.now], pair = here.device === output ? here.channel ?? 0 : 0
  const playsOn = `${devices.find((d) => d.uid === output)?.name ?? ''}${pair ? ` ${pair}/${pair + 1}` : ''}`

  // Changes output, channels, EQ and name in one go. With `to`: only says where it
  // plays. Returns the EQ that is in use then, or null if it did not work.
  const listen = async (mode: Listening, to: { device?: string; channel?: number; recall?: boolean } = {}): Promise<Rack | null> => {
    settle.current?.()
    if (postTimer.current) await flush()                            // belongs to what is in use now
    setListenError(''); setSwitching(true)
    try {
      const r = await fetch('/api/listening', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, ...to }) })
      const d = await r.json()
      if (d.listening) { setListening({ ...NOTHING, ...d.listening }); lastListening.current = inUse(d.listening) }
      if (d.error || !r.ok) { setListenError(d.error ?? 'That did not work.'); return null }
      if (d.device !== undefined) { setOutput(d.device); lastProfileDevice.current = d.device }
      setActivePreset(d.preset ?? '')
      loadRoutingOut()                                              // it may have fewer or more channels now
      if (!d.eq) return rackOut
      applyOut(d.eq)
      return rackFrom(d.eq)
    } catch { setListenError('The VSC engine did not answer.'); return null } finally { setSwitching(false) }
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
    if (postTimer.current) await flush()
    setPresetError('')
    const all = presetAll
    const d = await fetch('/api/presets/load', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(all ? { name } : { name, only: 'eq' }) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null)
    if (!d) { setPresetError(`“${name}” could not be loaded.`); return }
    remember(); eqSent.current.n++
    const next = rackFrom(d.eq ?? d)
    setRackOut(next); setBypassOut(false); setActivePreset(name)
    setActive(-1); setShowOut(tabDefaults(-1)); setSelectedId(next.global[0]?.id ?? null)
    if (!all) return
    if (d.routing) setRoutingOut(d.routing)
    fetch('/api/eq/in').then((r) => r.json()).then(applyIn).catch(() => {})
    fetch('/api/routing/in').then((r) => r.json()).then((rd: RoutingConfig) => setRoutingIn(rd)).catch(() => {})
  }

  const doUpdateCatalog = () => {
    setUpdating(true); setUpdateMsg('updating…')
    updateCatalog((done, total) => setUpdateMsg(`${done}/${total}`))
      .then((c) => { setCatalog(c); setUpdateMsg(`updated · ${c.models.length} models`) })
      .catch((e) => setUpdateMsg('failed: ' + e.message))
      .finally(() => setUpdating(false))
  }
  const deletePreset = (name: string) => {
    if (!name) return
    fetch('/api/presets/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
      .then((r) => r.json()).then((d) => setPresets(d.presets ?? [])).catch(() => {})
  }

  const selectOutput = (uid: string) => {
    setSwitching(true)
    fetch('/api/output-device', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid }) })
      .then((r) => r.json()).then((d) => { setOutput(d.current ?? uid) }).catch(() => {}).finally(() => setSwitching(false))
    fetch('/api/eq').then((r) => r.json()).then((d) => { if (d.numChannels) setNumChannels(d.numChannels) }).catch(() => {})
  }

  const selectInput = (uid: string) => {
    setInputSwitching(true)
    fetch('/api/input-device', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: uid || 'none' }) })
      .then((r) => r.json()).then((d) => {
        setInputUid(d.current ?? '')
        // The device's channel count changed → refresh the input EQ/mixer so the
        // channel tabs and mixer source strips match the new device.
        fetch('/api/eq/in').then((r) => r.json()).then((e) => { applyIn(e); setActive(-1) }).catch(() => {})
        fetch('/api/routing/in').then((r) => r.json()).then((rd: RoutingConfig) => setRoutingIn(rd)).catch(() => {})
      }).catch(() => {}).finally(() => setInputSwitching(false))
  }

  const setAppGain = (id: number, gain: number) => {
    setGainOverrides((o) => ({ ...o, [id]: gain }))   // optimistic, for smooth dragging
    if (appGainTimer.current) window.clearTimeout(appGainTimer.current)
    appGainTimer.current = window.setTimeout(() => {
      fetch('/api/app-mixer/gain', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, gain }) }).catch(() => {})
    }, 60)
  }

  // Mute keeps the volume in mind and brings it back.
  const beforeMute = useRef<Record<number, number>>({})
  const muteApp = (id: number, gain: number) => {
    if (gain > 0.0001) { beforeMute.current[id] = gain; setAppGain(id, 0) }
    else setAppGain(id, beforeMute.current[id] ?? 1)
  }

  // `browser` is required: tab ids are only unique within one browser, so
  // without it a Chrome id could be applied to a Firefox tab.
  const tabCommand = (browser: string, tabId: number,
                      cmd: 'playpause' | 'volume' | 'mute' | 'activate', value = 0) => {
    fetch('/api/browser/tab-command', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser, tabId, cmd, value }) }).catch(() => {})
  }

  const setTabVolume = (browser: string, tabId: number, v: number) => {
    setTabVolOverrides((o) => ({ ...o, [tabId]: v }))   // optimistic, for smooth dragging
    if (tabVolTimer.current) window.clearTimeout(tabVolTimer.current)
    tabVolTimer.current = window.setTimeout(() => tabCommand(browser, tabId, 'volume', v), 60)
  }

  const appTransport = (id: number, cmd: 'playpause' | 'next' | 'prev') => {
    fetch('/api/app-mixer/transport', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, cmd }) }).catch(() => {})
  }

  // Media keys are dropped silently without Accessibility, so offer the grant.
  const requestAccessibility = () => {
    fetch('/api/app-mixer/accessibility', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {})
  }

  const applyAudio = (patch: Partial<{ sampleRate: number; bufferSize: number }>) => {
    const body = { sampleRate: patch.sampleRate ?? audio.sampleRate, bufferSize: patch.bufferSize ?? audio.bufferSize }
    setAudio((a) => ({ ...a, ...body }))   // optimistic
    setSwitching(true)
    fetch('/api/audio-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then((r) => r.json()).then(setAudio).catch(() => {}).finally(() => setSwitching(false))
  }

  const setAutoProfiles = (on: boolean) => {
    setRemote((r) => ({ ...r, autoProfiles: on }))   // optimistic
    fetch('/api/settings/autoprofiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: on }) })
      .then((r) => r.json()).then(setRemote).catch(() => {})
  }

  const setMonitorFlag = (patch: Partial<Monitor>) => {
    setMonitor((m) => ({ ...m, ...patch }))   // optimistic
    fetch('/api/monitor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
      .then((r) => r.json()).then(setMonitor).catch(() => {})
  }

  const setFeedbackProtect = (on: boolean) => {
    setFeedback((f) => ({ ...f, enabled: on }))   // optimistic
    fetch('/api/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: on }) })
      .then((r) => r.json()).then((d) => setFeedback((f) => ({ ...f, ...d }))).catch(() => {})
  }

  const setMicMonitor = (on: boolean) => {
    fetch('/api/mic-monitor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }) })
      .then((r) => r.json()).then((d) => setMic({ on: !!d.on, blocked: d.blocked ?? [] })).catch(() => {})
  }

  const saveDucking = (next: Ducking) => {
    setDucking(next)   // optimistic
    fetch('/api/settings/ducking', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next) })
      .then((r) => r.json()).then((d) => { if (d.ducking) setDucking(d.ducking) }).catch(() => {})
  }
  const saveScene = () => {
    const name = sceneName.trim(); if (!name) return
    fetch('/api/scenes/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
      .then((r) => r.json()).then((d) => { setScenes(d.scenes ?? []); setActiveScene(d.active ?? ''); setSceneName('') }).catch(() => {})
  }
  const loadScene = (name: string) => {
    setActiveScene(name)   // optimistic; the poll confirms/clears it
    fetch('/api/scenes/load', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
      .then(() => {
        // The app mixer poll brings the recalled gains.
        fetch('/api/settings').then((r) => r.json()).then((d) => { if (d.ducking) setDucking(d.ducking) }).catch(() => {})
      }).catch(() => {})
  }
  const deleteScene = (name: string) => {
    fetch('/api/scenes/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
      .then((r) => r.json()).then((d) => { setScenes(d.scenes ?? []); setActiveScene(d.active ?? '') }).catch(() => {})
  }

  const appRole = (bundleId: string): Role => ducking.triggers.includes(bundleId) ? 'master' : ducking.exempt?.includes(bundleId) ? 'none' : 'slave'
  // Naming a master is reason enough to switch ducking on.
  const setAppRole = (bundleId: string, role: Role) => {
    const but = (list: string[] = []) => list.filter((b) => b !== bundleId)
    saveDucking({ ...ducking, enabled: ducking.enabled || role === 'master',
      triggers: role === 'master' ? [...but(ducking.triggers), bundleId] : but(ducking.triggers),
      exempt: role === 'none' ? [...but(ducking.exempt), bundleId] : but(ducking.exempt) })
  }
  // A tab follows its browser; only a role that differs is stored for it.
  const setTabRole = (browser: string, tabId: number, role: Role, browserRole: Role) => {
    const own = role === browserRole ? undefined : role
    setTabs((l) => l.map((b) => (b.browser !== browser ? b : { ...b, tabs: b.tabs.map((t) => (t.id === tabId ? { ...t, role: own } : t)) })))
    fetch('/api/browser/tab-role', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ browser, tabId, role: own ?? '' }) }).catch(() => {})
    if (role === 'master' && !ducking.enabled) saveDucking({ ...ducking, enabled: true })
  }

  const newPairingToken = () => {
    fetch('/api/settings/remote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ newToken: true }) })
      .then((r) => r.json()).then(setRemote).catch(() => {})
  }
  const setRemoteAccess = (on: boolean) => {
    setRemote((s) => ({ ...s, remote: on }))   // optimistic
    fetch('/api/settings/remote', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ remote: on }) })
      .then((r) => r.json()).then(setRemote).catch(() => {})
  }

  // Turning the headroom of a correction off (or back on with undo).
  const removeTrim = () => {
    remember()
    const next = { ...rack, trimDb: 0 }
    setRack(next); postEdit(next)
  }

  return {
    showSetup, setShowSetup, loaded, side, rackOut, rackIn, numChannels, active, setActive, selectedId, setSelectedId: useStable(setSelectedId), showOut, setShowOut,
    connected, devices, output, switching, inputDevices, inputUid, inputSwitching, audio, showSettings, setShowSettings,
    remote, monitor, feedback, mic, setMicMonitor, ducking, scenes, activeScene, sceneName, setSceneName, viz, setViz, presets, presetError, presetAll, setPresetAll, activePreset, catalog, hpFilter, setHpFilter, updating, updateMsg, view, setView, appMixer, tabs,
    collapsed, toggleCollapsed, nowPlaying, tabVolOverrides, gainOverrides, rack, bypass, canUndo, routing, numCh,
    pushRouting, bands, undo, patchBand: useStable(patchBand), addBand: useStable(addBand), removeBand: useStable(removeBand),
    plugins, micPart, setMicPart, lib, setupFrom, setSetupFrom, part, setPart, tab, setTab, toUse, settle, bypassed, clearStage, renamed,
    pair, playsOn, at, rackRoom, room, bus, outs, setup, phones,
    toggleBypass, switchSection, savePreset, applyCorrection, swapCorrection, listening, listen, listenError, setListenError, speakers, speakerMsg, speakerBusy, loadSpeakers, applySpeaker, loadPreset, doUpdateCatalog, deletePreset, removeTrim,
    selectOutput, selectInput, setAppGain, muteApp, tabCommand, setTabVolume, appTransport, requestAccessibility,
    applyAudio, setAutoProfiles, setMonitorFlag, setFeedbackProtect, saveDucking, saveScene, loadScene, deleteScene,
    appRole, setAppRole, setTabRole, newPairingToken, setRemoteAccess,
  }
}
export type Engine = ReturnType<typeof useEngine>
