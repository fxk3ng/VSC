import { useEffect, useRef, useState } from 'react'
import { get, Later, post, QUICKLY } from './api'
import { keep, usePoll } from './usePoll'
import type { Own as Sent } from './sync'

// The apps and browser tabs that play: volumes, what they play, ducking and scenes.

// Ducking: while a master plays, the slaves get quieter. 'none' is left alone.
export type Role = 'master' | 'slave' | 'none'
export type Ducking = { enabled: boolean; db: number; attackMs: number; releaseMs: number; triggers: string[]; exempt?: string[] }
// inUse: it plays, or did in the last minutes. transport: 'full' = an app with commands of its own,
// 'playpause' = a browser that lets us, 'setup' = one that would if it was allowed, 'extension' = one
// that needs the plugin, 'mediakey' = by media key, which goes to whatever plays now.
export type AppEntry = { id: number; pid: number; name: string; bundleId: string; icon: string; gain: number; inUse?: boolean
  transport: 'full' | 'playpause' | 'setup' | 'extension' | 'mediakey' | 'none' }
export type TabMeta = { title: string; artist: string; album: string; art: string }
export type BrowserTab = { id: number; title: string; url: string; icon: string; audible: boolean
  muted: boolean; playing: boolean; volume: number; inUse?: boolean; meta?: TabMeta | null; role?: Role }   // role: only if it differs from the browser's
export type Browser = { browser: string; tabs: BrowserTab[]; current?: boolean; roles?: boolean }           // of its plugin: the newest one; can duck
// What each player can tell differs: Music has the format, Spotify has none. Web players: BrowserTab.meta
export type NowPlaying = { id: number; title: string; artist: string; album: string; art: string
  kind: string; playing: boolean; sampleRate: number; bitRate: number; duration: number; position: number }
type Mixer = { available: boolean; accessibility: boolean; apps: AppEntry[]; loaded: boolean }

// A tab is only known within its browser: another one can have the same number.
export const tabKey = (browser: string, id: number) => `${browser}:${id}`

// Live levels of apps ("<id>") and tabs (tabKey). null: it plays, but nobody
// knows how loud. The meters draw them directly, without React.
export const levels = { now: {} as Record<string, number | null>, listeners: new Set<() => void>() }

// While a fader is dragged the page shows its own value; drop it once the engine
// reports the same, or after a while: another device may have moved it since.
type Own = Record<string, number>
const settled = (own: Own, reported: (readonly [string, number])[], moved: Own, ms: number) => {
  const done = reported.filter(([id, v]) => id in own && (Math.abs(own[id] - v) < 0.01 || performance.now() - (moved[id] ?? 0) > ms))
  if (!done.length) return own
  const next = { ...own }
  for (const [id] of done) delete next[id]
  return next
}
const FOLDED = 'vsc.tabsCollapsed'
const folded = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(FOLDED) || '{}') } catch { return {} } }

export function useApps(visible: boolean, report: (x: unknown) => void, own: Sent) {
  const [appMixer, setAppMixer] = useState<Mixer>({ available: false, accessibility: false, apps: [], loaded: false })
  const [tabs, setTabs] = useState<Browser[]>([])
  const [nowPlaying, setNowPlaying] = useState<NowPlaying[]>([])
  const [ducking, setDucking] = useState<Ducking>({ enabled: false, db: 20, attackMs: 80, releaseMs: 400, triggers: [] })
  // Scenes: one-tap recall of volumes and ducking.
  const [scenes, setScenes] = useState<string[]>([])
  const [activeScene, setActiveScene] = useState('')
  const [sceneName, setSceneName] = useState('')
  const [gainOverrides, setGainOverrides] = useState<Own>({}), [tabVolOverrides, setTabVolOverrides] = useState<Own>({})
  const moved = useRef<Own>({})                                       // when, by app or tab
  const [later] = useState(() => new Later(60))                       // every fader has its own place in it
  const failed = (d: { error?: string }) => { if (d.error) report(d.error) }

  // Rows that are folded away, also after a reload.
  const [collapsed, setCollapsed] = useState(folded)
  // The window and the panel of the menu bar are two pages: what is folded in one is in the other.
  useEffect(() => {
    const look = () => { if (!document.hidden) setCollapsed((c) => { const now = folded(); return JSON.stringify(now) === JSON.stringify(c) ? c : now }) }
    addEventListener('storage', look); document.addEventListener('visibilitychange', look)
    return () => { removeEventListener('storage', look); document.removeEventListener('visibilitychange', look) }
  }, [])
  const toggleCollapsed = (row: string) => {
    const next = { ...folded(), [row]: !collapsed[row] }
    setCollapsed(next)
    try { localStorage.setItem(FOLDED, JSON.stringify(next)) } catch { /* open again next time */ }
  }

  usePoll<{ levels?: Record<string, number | null> }>('/api/app-mixer/levels', 40, visible, (d) => {
    levels.now = d.levels ?? {}
    for (const f of levels.listeners) f()
  })
  usePoll<{ available?: boolean; accessibility?: boolean; apps?: (AppEntry & { level: number })[] }>('/api/app-mixer', 500, visible, (d) => {
    const apps = (d.apps ?? []).map(({ level: _, ...a }) => a)
    setAppMixer(keep<Mixer>({ available: !!d.available, accessibility: !!d.accessibility, apps, loaded: true }))
    setGainOverrides((o) => settled(o, apps.map((a) => [`${a.id}`, a.gain] as const), moved.current, 1000))
  }, 'apps')
  // Quicker once there are any.
  usePoll<{ browsers?: Browser[] }>('/api/browser/tabs', tabs.some((b) => b.tabs.length > 0) ? 300 : 1000, visible, (d) => {
    const list = d.browsers ?? []
    setTabs(keep(list))
    setTabVolOverrides((o) => settled(o, list.flatMap((b) => b.tabs.map((t) => [tabKey(b.browser, t.id), t.volume] as const)), moved.current, 2500))      // by way of its browser
  }, 'tabs')
  // Slower: each query costs Apple events.
  usePoll<{ apps?: NowPlaying[] }>('/api/now-playing', 1000, visible, (d) => setNowPlaying(keep(d.apps ?? [])))
  // The mark of the scene in use goes away as soon as a fader moves.
  const takeScenes = (d: { scenes?: string[]; active?: string }) => { if (d.scenes) setScenes(keep(d.scenes)); setActiveScene(d.active ?? '') }
  usePoll('/api/scenes', 1200, visible, takeScenes, 'scenes')

  const setAppGain = (id: number, gain: number) => {
    setGainOverrides((o) => ({ ...o, [id]: gain })); moved.current[id] = performance.now()
    later.put(`app ${id}`, () => post('/api/app-mixer/gain', { id, gain }, QUICKLY).then(failed, report))
  }
  // Mute keeps the volume in mind and brings it back.
  const beforeMute = useRef<Own>({})
  const muteApp = (id: number, gain: number) => {
    if (gain > 0.0001) { beforeMute.current[id] = gain; setAppGain(id, 0) }
    else setAppGain(id, beforeMute.current[id] ?? 1)
  }
  const appTransport = (id: number, cmd: 'playpause' | 'next' | 'prev') => { post('/api/app-mixer/transport', { id, cmd }).catch(report) }
  // Media keys are dropped silently without this permission, so offer to grant it.
  const requestAccessibility = () => { post('/api/app-mixer/accessibility').catch(report) }

  const tabCommand = (browser: string, tabId: number, cmd: 'playpause' | 'volume' | 'mute' | 'activate', value = 0) => post('/api/browser/tab-command', { browser, tabId, cmd, value }, QUICKLY).catch(report)
  const setTabVolume = (browser: string, tabId: number, v: number) => {
    setTabVolOverrides((o) => ({ ...o, [tabKey(browser, tabId)]: v })); moved.current[tabKey(browser, tabId)] = performance.now()
    later.put(`tab ${tabKey(browser, tabId)}`, () => tabCommand(browser, tabId, 'volume', v))
  }

  const wanted = useRef<Ducking | null>(null)
  const saveDucking = (next: Ducking) => {
    setDucking(next); wanted.current = next; own.touch()
    later.put('ducking', () => own.run(post('/api/settings/ducking', next)).then((d) => { if (d.ducking && wanted.current === next) setDucking(d.ducking); failed(d) }, report))
  }
  const saveScene = () => {
    const name = sceneName.trim(); if (!name) return
    post('/api/scenes/save', { name }).then((d) => { failed(d); if (!d.error) { takeScenes(d); setSceneName('') } }, report)
  }
  const loadScene = (name: string) => {
    setActiveScene(name)                                              // the poll confirms or clears it, and brings the volumes
    post('/api/scenes/load', { name }).then((d) => { failed(d); return get('/api/settings') }).then((d) => { if (d.ducking) setDucking(d.ducking) }).catch(report)
  }
  const deleteScene = (name: string) => { post('/api/scenes/delete', { name }).then((d) => { failed(d); if (!d.error) takeScenes(d) }, report) }

  const appRole = (bundleId: string): Role => (ducking.triggers.includes(bundleId) ? 'master' : ducking.exempt?.includes(bundleId) ? 'none' : 'slave')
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
    post('/api/browser/tab-role', { browser, tabId, role: own ?? '' }).catch(report)
    if (role === 'master' && !ducking.enabled) saveDucking({ ...ducking, enabled: true })
  }

  return {
    appMixer, tabs, nowPlaying, ducking, setDucking, scenes, activeScene, sceneName, setSceneName, gainOverrides, tabVolOverrides, collapsed, toggleCollapsed,
    setAppGain, muteApp, appTransport, requestAccessibility, tabCommand, setTabVolume, saveDucking, saveScene, loadScene, deleteScene, appRole, setAppRole, setTabRole,
  }
}
