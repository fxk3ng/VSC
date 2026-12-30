import { memo, useEffect, useRef, useState } from 'react'
import { gainToPos, posToGain } from './RoutingView'
import { Glide } from './meters'
import BrowserPlugin from './BrowserPlugin'
import { Btn, Check, ConfirmBtn, DbInput, Icon, NumField, Range } from './ui'
import { AppEntry, Browser, BrowserTab, Engine, Role, levels, tabKey } from './useEngine'
import { useStable } from './usePoll'
import { isLinux } from './system'
import { MidiSpot } from './midi'

// Which app row a browser extension's tabs belong under. Keys are what the
// extensions report; values are matched against the app's localised name.
const BROWSER_APP: Record<string, string[]> = { firefox: ['firefox'], chrome: ['google chrome'], chromium: ['chromium'], brave: ['brave'], edge: ['microsoft edge'], vivaldi: ['vivaldi'], opera: ['opera'] }
const isBrowser = (key: string, app: string) => (BROWSER_APP[key] ?? []).some((n) => app.toLowerCase().includes(n))

// A tab has another number every time, so a MIDI control belongs to the website.
const siteOf = (url: string) => { try { return new URL(url).hostname } catch { return '' } }

// Runs `draw` with the level now and after every poll, outside React. null: unknown.
function useLevel(id: string, draw: (v: number | null) => void) {
  const latest = useStable(draw)
  useEffect(() => {
    const f = () => latest(levels.now[id] === undefined ? 0 : levels.now[id])
    f()
    levels.listeners.add(f)
    return () => { levels.listeners.delete(f) }
  }, [id])
}

// Level bar and fader share one scale. The colours stay in place; a dark cover
// moves over them, so amber and red always mean the same level.
export const Bar = memo(function Bar({ id, of }: { id: string; of: 'app' | 'tab' }) {
  const cover = useRef<HTMLElement>(null)
  const glide = useRef<Glide>()
  glide.current ??= new Glide((frac) => { if (cover.current) cover.current.style.transform = `scaleX(${(1 - frac).toFixed(4)})` })
  useLevel(id, (v) => glide.current!.set(v ?? 0))
  useEffect(() => () => glide.current?.stop(), [])
  return <span className="well lit" data-meter={of}><i ref={cover} /></span>
})

// The loudest value of the last half second, so that it can be read.
const Level = memo(function Level({ id }: { id: string }) {
  const text = useRef<HTMLSpanElement>(null)
  const held = useRef({ top: 0, since: 0 })
  useLevel(id, (v) => {
    const h = held.current, t = performance.now()
    h.top = Math.max(h.top, v ?? 0)
    if (t - h.since < 450 || !text.current) return
    text.current.title = v === null ? 'This page does not let its level be measured while other tabs play' : 'Level right now, after the volume (dBFS)'
    text.current.textContent = v === null ? 'playing' : h.top <= 0.0001 ? 'silent' : `${(20 * Math.log10(h.top)).toFixed(1).replace('-', '−')} dB`
    text.current.classList.toggle('clip', h.top >= 1)
    held.current = { top: 0, since: t }
  })
  return <span className="level" ref={text} title="Level right now, after the volume (dBFS)">silent</span>
})

export const Fader = (p: { midi?: [string, string]; gain: number; label: string; title: string; max?: number; onGain: (g: number) => void }) => (<>
  <span className="unity" aria-hidden="true" />
  <Range className="fader" min={0} max={1} step={0.001} value={gainToPos(p.gain)} aria-label={p.label} title={p.title}
    aria-valuetext={p.gain <= 0.0001 ? 'muted' : `${(20 * Math.log10(p.gain)).toFixed(1)} dB`}
    onChange={(e) => p.onGain(Math.min(posToGain(+e.target.value), p.max ?? Infinity))}
    // The step of 0.001 is made for dragging; by key it would take forever.
    onKeyDown={(e) => {
      const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key]
      if (!d || e.metaKey || e.ctrlKey) return
      e.preventDefault()
      const db = p.gain <= 0.0004 ? -70 : 20 * Math.log10(p.gain)
      const next = e.shiftKey ? db + d * 0.1 : Math.round(db + d)
      p.onGain(next <= -70 ? 0 : Math.min(Math.pow(10, Math.min(6, next) / 20), p.max ?? Infinity))
    }}
    onDoubleClick={() => p.onGain(1)} />
  {p.midi && <MidiSpot target={p.midi[0]} label={p.midi[1]} />}
</>)

// Title, artist and only the format details the source really reports.
function TrackInfo(p: { tab?: boolean; art: string; title: string; artist: string; album: string; kind?: string; sampleRate?: number; bitRate?: number; duration?: number }) {
  const tags = [p.sampleRate && `${+(p.sampleRate / 1000).toFixed(1)} kHz`, p.bitRate && `${p.bitRate} kbps`, p.kind].filter(Boolean)
  return (
    <div className={`track-info ${p.tab ? 'sub' : ''}`}>
      {p.art && <img src={p.art} alt="" onError={(e) => { e.currentTarget.style.visibility = 'hidden' }} />}
      <div className="who"><span className="name"><span>{p.title}</span>{p.artist && <span className="dim"> · <span>{p.artist}</span></span>}{p.album && <span className="dim"> · <span>{p.album}</span></span>}</span></div>
      {tags.map((t) => <span key={String(t)} className="tag">{t}</span>)}
      {!!p.duration && <span className="dim">{Math.floor(p.duration / 60)}:{String(Math.floor(p.duration % 60)).padStart(2, '0')}</span>}
    </div>
  )
}

// Pressing the lit one again leaves this app or tab out of ducking.
function RoleBtns(p: { name: string; role: Role; onRole: (r: Role) => void; disabled?: boolean; why?: string }) {
  const btn = (r: 'master' | 'slave', text: string, title: string) =>
    <Btn on={p.role === r} aria-label={`${text}: ${p.name}`} disabled={p.disabled} title={p.why ?? title} onClick={() => p.onRole(p.role === r ? 'none' : r)}>{text}</Btn>
  return (
    <div className="group roles" role="group" aria-label={`Ducking of ${p.name}`}>
      {btn('master', 'Master', 'While this plays, everything marked Slave gets quieter')}
      {btn('slave', 'Slave', 'Gets quieter while a master plays')}
    </div>
  )
}

const AppRow = memo(function AppRow({ a, gain, count, folded, role, onRole, onFold, onGain, onMute, onTransport }: {
  a: AppEntry; gain: number; count: string; folded: boolean; role: Role; onRole: (bundleId: string, r: Role) => void
  onFold: (id: number) => void; onGain: (id: number, g: number) => void; onMute: (id: number, g: number) => void; onTransport: (id: number, cmd: 'playpause' | 'next' | 'prev') => void
}) {
  const who = (<>
    <span className="caret">{count && <Icon name={folded ? 'right' : 'down'} />}</span>
    {a.icon ? <img src={a.icon} alt="" /> : <span className="noicon" />}
    <span className="name">{a.name}</span>
    {count && <span className="dim">{count}</span>}
  </>)
  const muted = gain <= 0.0001
  const cmds = a.transport === 'full' || a.transport === 'mediakey' ? (['prev', 'playpause', 'next'] as const) : a.transport === 'playpause' ? (['playpause'] as const) : []
  const words = { playpause: 'Play or pause', next: 'Next track', prev: 'Previous track' }
  const muteTitle = a.transport === 'setup' ? `To play or pause tabs in ${a.name}, install the browser plugin, or enable View → Developer → “Allow JavaScript from Apple Events”.`
    : a.transport === 'extension' ? `Play and pause for tabs in ${a.name} need the browser plugin.` : `Mute ${a.name}`
  return (
    <div className="app">
      {count ? <button type="button" className="who" aria-expanded={!folded} title={`${folded ? 'Show' : 'Hide'} ${count === '♪' ? 'track info' : count}`} onClick={() => onFold(a.id)}>{who}</button>
        : <div className="who">{who}</div>}
      <div className="track">
        <Bar id={`${a.id}`} of="app" />
        <Fader midi={[`app:${a.bundleId || a.name}`, a.name]} gain={gain} label={`${a.name} volume`} title="Volume. Double-click for 0 dB" onGain={(g) => onGain(a.id, g)} />
      </div>
      <Level id={`${a.id}`} />
      <DbInput gain={gain} onCommit={(g) => onGain(a.id, g)} title={`Volume of ${a.name} in dB`} />
      <RoleBtns name={a.name} role={role} onRole={(r) => onRole(a.bundleId, r)} disabled={!a.bundleId} why={a.bundleId ? undefined : 'This app has no identifier, so it cannot be chosen'} />
      <div className="acts">
        <Btn look="mute" on={muted} aria-label={`Mute ${a.name}`} title={muteTitle} onClick={() => onMute(a.id, gain)}>{muted ? 'Muted' : 'Mute'}</Btn>
        {cmds.map((c) => <Btn key={c} look="icon" aria-label={`${words[c]}: ${a.name}`} onClick={() => onTransport(a.id, c)}
          title={a.transport === 'mediakey' ? `${words[c]}. Sent as a media key, which macOS gives to the app that is playing now, usually ${a.name}` : words[c]}>
          <Icon name={c === 'playpause' ? 'play' : c} /></Btn>)}
      </div>
    </div>
  )
})

const TabRow = memo(function TabRow({ t, browser, vol, browserRole, onRole, onVolume, onCommand }: {
  t: BrowserTab; browser: string; vol: number; browserRole: Role | null   // null: an old extension, which cannot duck
  onRole: (browser: string, id: number, r: Role, browserRole: Role) => void
  onVolume: (browser: string, id: number, v: number) => void; onCommand: (browser: string, id: number, cmd: 'playpause' | 'mute' | 'activate', v?: number) => void
}) {
  const name = t.title || t.url, site = siteOf(t.url)
  return (<>
    <div className="app sub" data-browser={browser} data-tab={t.id}>
      <div className="who">
        <span className="caret" />
        {t.icon ? <img src={t.icon} alt="" onError={(e) => { e.currentTarget.style.visibility = 'hidden' }} /> : <span className="noicon" />}
        <a className="name" href={t.url || '#'} title={`Show this tab\n${t.url}`} onClick={(e) => { e.preventDefault(); onCommand(browser, t.id, 'activate') }}>{name}</a>
      </div>
      <div className="track">
        <Bar id={`${browser}:${t.id}`} of="tab" />
        <Fader midi={site ? [`tab:${browser}:${site}`, `${site.replace(/^www\./, '')} in ${browser[0].toUpperCase()}${browser.slice(1)}`] : undefined} gain={vol} max={1} label={`${name} volume`} title="Tab volume. Browsers cannot go above 0 dB. Double-click to reset" onGain={(g) => onVolume(browser, t.id, g)} />
      </div>
      <Level id={`${browser}:${t.id}`} />
      <DbInput gain={vol} max={1} onCommit={(g) => onVolume(browser, t.id, g)} title={`Tab volume in dB: ${name}`} />
      <RoleBtns name={name} role={t.role ?? browserRole ?? 'none'} onRole={(r) => onRole(browser, t.id, r, browserRole ?? 'none')} disabled={!browserRole} why={browserRole ? undefined : 'Needs the current version of the browser plugin'} />
      <div className="acts">
        <Btn look="mute" on={t.muted} aria-label={`Mute tab ${name}`} onClick={() => onCommand(browser, t.id, 'mute', t.muted ? 0 : 1)}>{t.muted ? 'Muted' : 'Mute'}</Btn>
        <Btn look="icon" aria-label={`Play or pause: ${name}`} title="Play or pause this tab" onClick={() => onCommand(browser, t.id, 'playpause')}><Icon name="play" /></Btn>
      </div>
    </div>
    {t.meta && <TrackInfo tab {...t.meta} />}
  </>)
})

export const tabCount = (tabs: unknown[]) => `${tabs.length} tab${tabs.length > 1 ? 's' : ''}`

// Rows keep their place: new ones come last, and none leaves while the pointer is on the list.
function useRows(all: string[], shown: (k: string) => boolean, hold: boolean) {
  const rows = useRef<string[]>([]), there = new Set(all)
  rows.current = rows.current.filter((k) => there.has(k) && (hold || shown(k)))
  rows.current = [...rows.current, ...all.filter((k) => shown(k) && !rows.current.includes(k))]
  return rows.current
}

// The apps, each with its tabs. Only what plays, or did in the last minutes; with `silent` also the
// rest, and `quiet` is how many those are. hold: nothing leaves now.
export function useAppList(apps: AppEntry[], browsers: Browser[], silent: boolean, hold: boolean) {
  const own = (a: AppEntry) => browsers.find((b) => isBrowser(b.browser, a.name) && b.tabs.length > 0)
  const plays = new Set([...apps.filter((a) => a.inUse !== false || own(a)?.tabs.some((t) => t.inUse !== false)).map((a) => `${a.id}`),
    ...browsers.flatMap((b) => b.tabs.filter((t) => t.inUse !== false).map((t) => tabKey(b.browser, t.id)))])
  const every = [...apps.map((a) => `${a.id}`), ...browsers.flatMap((b) => (apps.some((a) => own(a) === b) ? b.tabs.map((t) => tabKey(b.browser, t.id)) : []))]
  const rows = useRows(every, (k) => silent || plays.has(k), hold && !silent)
  const list = rows.flatMap((k) => {
    const a = apps.find((x) => `${x.id}` === k), b = a && own(a)
    return a ? [{ a, b, tabs: b ? rows.flatMap((r) => b.tabs.filter((t) => tabKey(b.browser, t.id) === r)) : [] }] : []
  })
  const foldKey = (a: AppEntry) => own(a)?.browser || `app:${a.id}`
  return { list, foldKey, quiet: every.filter((k) => !plays.has(k)).length }
}

export default function AppsView({ e }: { e: Engine }) {
  const { apps, available, loaded, accessibility } = e.appMixer
  const [silent, setSilent] = useState(false), [over, setOver] = useState(false)
  const { list, foldKey, quiet } = useAppList(apps, e.tabs, silent, over)
  const onFold = useStable((id: number) => { const a = apps.find((x) => x.id === id); if (a) e.toggleCollapsed(foldKey(a)) })
  const onGain = useStable(e.setAppGain), onMute = useStable(e.muteApp), onTransport = useStable(e.appTransport)
  const onVolume = useStable(e.setTabVolume), onCommand = useStable(e.tabCommand)
  const onRole = useStable(e.setAppRole), onTabRole = useStable(e.setTabRole)
  if (!loaded) return <p className="empty" aria-busy="true">Looking for apps…</p>
  if (!available) return (
    isLinux(e.remote.platform) ? <p className="empty">The app mixer needs PipeWire, and VSC cannot reach it.</p> :
    <p className="empty">The app mixer needs <b>macOS 14.4</b> or newer and the audio-recording permission. Allow <b>VSC Engine</b> under
      System Settings → Privacy &amp; Security → Screen &amp; System Audio Recording, then start the engine again.</p>)
  const noExtension = Object.keys(BROWSER_APP).filter((k) => !e.tabs.some((b) => b.browser === k && b.current) && apps.some((a) => isBrowser(k, a.name)))
  return (<>
    <div className="tools">
      <span className="dim">Scene</span>
      {e.scenes.map((n) => (
        <span key={n} className="group">
          <Btn on={n === e.activeScene} title={`Use ${n}: volumes and ducking`} onClick={() => e.loadScene(n)}>{n}</Btn>
          <ConfirmBtn look="plain icon" label={`Delete scene ${n}`} onConfirm={() => e.deleteScene(n)}><Icon name="close" /></ConfirmBtn>
        </span>
      ))}
      <input className="field" placeholder="Save volumes as…" aria-label="Scene name" value={e.sceneName} style={{ width: 160 }}
        onChange={(x) => e.setSceneName(x.target.value)} onKeyDown={(x) => { if (x.key === 'Enter') e.saveScene() }} />
      <Btn onClick={e.saveScene} disabled={!e.sceneName.trim()}>Save</Btn>
      <span className="grow" />
      <Check on={e.ducking.enabled} onChange={(on) => e.saveDucking({ ...e.ducking, enabled: on })} title="While an app or tab marked Master plays, everything marked Slave gets quieter">Ducking</Check>
      {e.ducking.enabled && <label className="gain">by<NumField label="Ducking in dB" value={Math.round(e.ducking.db)} min={3} max={60} step={1} digits={0} onChange={(v) => e.saveDucking({ ...e.ducking, db: v })} />dB</label>}
    </div>
    {!list.length && <p className="empty">No app is playing audio right now. Start something and it appears here.</p>}
    <div className={`rows ${e.ducking.enabled ? '' : 'no-duck'}`} hidden={!list.length} onPointerEnter={() => setOver(true)} onPointerLeave={() => setOver(false)}>
      <div className="titles" aria-hidden="true"><span>App</span><span>Level and volume, the line marks 0 dB</span><span style={{ textAlign: 'right' }}>Level</span><span>Volume</span><span>Ducking</span><span /></div>
      {list.map(({ a, b, tabs }) => {
        const np = e.nowPlaying.find((n) => n.id === a.id), folded = !!e.collapsed[foldKey(a)]
        return (
          <div key={a.id}>
            <AppRow a={a} gain={e.gainOverrides[a.id] ?? a.gain} count={tabs.length ? tabCount(tabs) : np ? '♪' : ''} folded={folded} role={e.appRole(a.bundleId)} onRole={onRole}
              onFold={onFold} onGain={onGain} onMute={onMute} onTransport={onTransport} />
            {!folded && np && <TrackInfo {...np} />}
            {!folded && b && tabs.map((t) => <TabRow key={t.id} t={t} browser={b.browser} vol={e.tabVolOverrides[tabKey(b.browser, t.id)] ?? t.volume} browserRole={b.roles ?? b.current ? e.appRole(a.bundleId) : null} onRole={onTabRole} onVolume={onVolume} onCommand={onCommand} />)}
          </div>
        )
      })}
    </div>
    {quiet > 0 && <p style={{ margin: '12px 0' }}><Btn look="small" on={silent} title="Apps and tabs that have not played for 10 minutes, or never did" onClick={() => setSilent(!silent)}>{silent ? 'Hide' : 'Show'} silent apps and tabs ({quiet})</Btn></p>}
    {noExtension.length > 0 && <div className="plugins"><p className="hint">With the browser plugin, every tab gets its own volume, mute and ducking.</p><BrowserPlugin e={e} only={noExtension} /></div>}
    {!accessibility && <p className="hint">Some play and pause buttons need the Accessibility permission. <Btn look="small" onClick={e.requestAccessibility}>Grant access</Btn> Then open this view again.</p>}
    <details className="help">
      <summary>How this works</summary>
      <p>Only what plays is listed. It stays for 10 minutes after its last sound.</p>
      <p>At 0 dB an app plays untouched. At any other volume it runs through VSC.</p>
      <p><b>Ducking:</b> while a <b>Master</b> plays, every <b>Slave</b> gets quieter. Press the lit button again to leave an app out. Apps start as slaves, and their choice is kept. A tab follows its browser until you give it its own role, which lasts until the tab is closed.</p>
      <p><b>Play and pause:</b> {isLinux(e.remote.platform) ? 'For every app that the media controls of your desktop show. For single tabs, a browser needs the browser plugin.'
        : 'Spotify and Music can be controlled directly. Chrome, Edge, Brave and Safari need View → Developer → “Allow JavaScript from Apple Events”, or the browser plugin. Firefox needs the plugin.'}</p>
      <p><b>Mute</b> works for every app and remembers the volume.</p>
    </details>
  </>)
}
