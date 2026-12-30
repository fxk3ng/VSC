import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { get, post } from './api'
import { Bar, Fader, tabCount, useAppList } from './AppsView'
import { Glide } from './meters'
import MenuMore from './MenuMore'
import { LISTEN } from './OutputOf'
import type { Meters } from './RoutingView'
import { Own, useMarks, useNews, whose } from './sync'
import { Btn, ConfirmBtn, DbInput, Icon } from './ui'
import { tabKey, useApps } from './useApps'
import { useMonitor, type Device } from './useDevices'
import type { Listening, ListeningState } from './useEngine'
import { keep, usePoll } from './usePoll'
import { useRouting } from './useRouting'

// What the icon in the menu bar opens: the apps, and what is needed now and then without the
// window. It uses little of the page, so it is there at once. /?menu#more, from a click with the
// Option key held, also has the devices and the format, every app, and the volumes in numbers. The
// key alone changes between the two while the panel is open.

type Profile = { device?: string; preset?: string; listening?: ListeningState }
type Sound = { place?: string; preset?: string; bypass?: boolean; on?: boolean; room?: { on?: boolean } }
const tell = (what: string, more = {}) => post('/api/window', { do: what, ...more }).catch(() => {})

// Loudest channel of the output, on the scale of the fader.
function MasterBar() {
  const cover = useRef<HTMLElement>(null), glide = useRef<Glide>()
  glide.current ??= new Glide((frac) => { if (cover.current) cover.current.style.transform = `scaleX(${(1 - frac).toFixed(4)})` })
  usePoll<Meters>('/api/meters', 40, true, (m) => glide.current!.set(Math.max(0, ...(m.outputs ?? []))))
  useEffect(() => () => glide.current?.stop(), [])
  return <span className="well lit"><i ref={cover} /></span>
}

// fold: the tabs of a browser, below its row.
const Row = (p: { icon: ReactNode; name: string; more?: string; fold?: { away: boolean; what: string; turn: () => void }; sub?: boolean; bar: ReactNode; gain: number; max?: number; digits?: boolean; muted: boolean; onGain: (g: number) => void; onMute: () => void; onPlay?: () => void }) => (
  <div className={`menu-row ${p.sub ? 'sub' : ''}`}>
    <span className="pic" onClick={p.fold?.turn}>{p.icon}</span>
    <div className="what">
      <div className="top">{p.fold ? <button type="button" className="name" aria-expanded={!p.fold.away} title={`${p.fold.away ? 'Show' : 'Hide'} ${p.fold.what}`} onClick={p.fold.turn}>
        <span className="long">{p.name}<span className="dim"> · {p.fold.what}</span></span><Icon name={p.fold.away ? 'right' : 'down'} /></button>
        : <span className="name" title={p.name}>{p.name}{p.more && <span className="dim"> · {p.more}</span>}</span>}{p.digits && <DbInput gain={p.gain} max={p.max} title={`${p.name} volume in dB`} onCommit={p.onGain} />}</div>
      <div className="track">{p.bar}<Fader gain={p.gain} max={p.max} label={`${p.name} volume`} title="Volume. Double-click for 0 dB" onGain={p.onGain} /></div>
    </div>
    {p.onPlay && <Btn look="icon plain" aria-label={`Play or pause: ${p.name}`} title="Play or pause" onClick={p.onPlay}><Icon name="play" /></Btn>}
    <Btn look="mute icon" on={p.muted} aria-label={`Mute ${p.name}`} title={p.muted ? 'Muted' : 'Mute'} onClick={p.onMute}><Icon name={p.muted ? 'silent' : 'sound'} /></Btn>
  </div>
)
const Pic = ({ src }: { src: string }) => (src ? <img src={src} alt="" onError={(e) => { e.currentTarget.style.visibility = 'hidden' }} /> : <i />)

export default function Menu() {
  const [problem, setProblem] = useState(''), report = (x: unknown) => setProblem(x instanceof Error ? x.message : String(x))
  const [own] = useState(() => new Own()), [busy, setBusy] = useState(false), [more, setMore] = useState(() => location.hash === '#more')
  const [out, setOut] = useState<Profile>({}), [sound, setSound] = useState<Sound>({}), [devices, setDevices] = useState<Device[]>([])
  const m = useMonitor(report), routing = useRouting('routing', report, () => false), apps = useApps(true, report, own)
  const takeSound = (d: Sound) => { if (d.place) whose.place = d.place; setSound(keep<Sound>({ preset: d.preset ?? '', bypass: d.bypass ?? d.on === false, room: { on: d.room?.on !== false } })) }
  useNews<Profile>('output', '/api/output-profile', own, (d) => setOut(keep(d)))
  useNews<Sound>('sound', '/api/eq', own, takeSound)
  usePoll<{ devices?: Device[] }>('/api/output-devices', 2000, true, (d) => setDevices(keep(d.devices ?? [])), 'output')
  useMarks(true)
  useEffect(() => {
    get<Profile>('/api/output-profile').then(setOut).catch(report); get<Sound>('/api/eq').then(takeSound).catch(() => {})
    m.load(); routing.load()
  }, [])

  const now = out.listening?.now, here = now && out.listening?.[now], channel = here?.channel ?? 0, phones = now === 'headphones'
  const device = devices.find((d) => d.uid === out.device)?.name ?? here?.deviceName ?? ''
  const listen = (mode: Listening, to?: { device?: string; channel?: number; recall?: boolean }) => {
    if (mode === now && !to) return
    setProblem(''); setBusy(true)
    own.run(post<Profile>('/api/listening', { mode, ...to })).then((d) => { if (d.listening) setOut((o) => ({ ...o, ...d, device: d.device ?? o.device })); if (d.error) report(d.error); routing.load() }, report).finally(() => setBusy(false))
  }
  const restart = () => { setProblem(''); setBusy(true); own.run(post('/api/output-device', { uid: out.device })).then((d) => { if (d.error) report(d.error) }, report).finally(() => setBusy(false)) }
  // Shown at once, like Mono and Dim.
  const compare = (room: boolean, off: boolean) => {
    const was = sound
    setSound(room ? { ...sound, room: { on: !off } } : { ...sound, bypass: off })
    own.run(post<{ bypass?: boolean }>(room ? '/api/eq/room/bypass' : '/api/eq/bypass', { on: off, ...(whose.place ? { place: whose.place } : {}) })).then((d) => { if (d.error) { setSound(was); report(d.error) } }, (x) => { setSound(was); report(x) })
  }

  const [over, setOver] = useState(false), { list, foldKey } = useAppList(apps.appMixer.apps, apps.tabs, more, over)
  const c = routing.state, setMaster = (master: number) => { if (c) routing.stepTo('master', { ...c, master }) }

  // The window around this page is as high as what is in it, as far as the screen allows. Then the list scrolls.
  const box = useRef<HTMLDivElement>(null), rows = useRef<HTMLDivElement>(null), told = useRef(0)
  useLayoutEffect(() => {
    const measure = () => {
      const high = (x: Element) => x.getBoundingClientRect().height          // not rounded, or the sum is a little short
      const h = Math.ceil([...box.current!.children].reduce((t, x) => t + (x.contains(rows.current) ? high(rows.current!) + (x as HTMLElement).offsetHeight - x.clientHeight : high(x)), 0) - 0.01)
      if (h !== told.current) { told.current = h; tell('sizeMenu', { height: h, more }) }
    }
    const look = new ResizeObserver(measure)
    for (const x of [...box.current!.children, rows.current!]) look.observe(x)
    measure()
    return () => look.disconnect()
  }, [!problem, more])
  useEffect(() => {
    // In a field, Escape is for what was typed there, and Option may be part of a character.
    const h = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.target as Element).matches?.('input:not([type=range])')) return
      if (e.key === 'Escape') tell('closeMenu')
      if (e.key === 'Alt') { e.preventDefault(); location.hash = location.hash === '#more' ? '' : 'more' }
    }
    const which = () => setMore(location.hash === '#more')
    addEventListener('keydown', h); addEventListener('hashchange', which)
    return () => { removeEventListener('keydown', h); removeEventListener('hashchange', which) }
  }, [])

  return (
    <div className="menu" ref={box} onContextMenu={(e) => e.preventDefault()}>
      {problem && <div className="note" role="alert"><span>{problem}</span><Btn look="small" onClick={() => setProblem('')}>OK</Btn></div>}
      <section>
        <div className="group" role="group" aria-label="Listen with">
          {LISTEN.map(([mode, name, icon, what]) => <Btn key={mode} on={now === mode} disabled={busy || !now} title={`Listen with ${what}`} onClick={() => listen(mode)}>{icon}{name}</Btn>)}
        </div>
        <Row icon={<svg className="logo" viewBox="0 0 24 16" aria-hidden="true"><path d="M1 14C6.5 14 7 3 12 3S17.5 14 23 14" /><circle cx="12" cy="3" r="2.3" /></svg>}
          name="Master" more={device && `${device}${channel ? ` ${channel}/${channel + 1}` : ''}`} bar={<MasterBar />} digits={more} gain={c?.master ?? 1} onGain={setMaster} muted={m.monitor.mute} onMute={() => m.setMonitorFlag({ mute: !m.monitor.mute })} />
        <div className="group" role="group" aria-label="Sound">
          <Btn on={m.monitor.mono} onClick={() => m.setMonitorFlag({ mono: !m.monitor.mono })} title="Play both channels as one">Mono</Btn>
          <Btn look="warn" on={m.monitor.dim} onClick={() => m.setMonitorFlag({ dim: !m.monitor.dim })} title="Turn the output down by 20 dB">Dim</Btn>
          <Btn on={!sound.bypass} onClick={() => compare(false, !sound.bypass)} title={out.preset ? `The EQ: ${out.preset}` : 'The EQ of this output'}>EQ</Btn>
          <Btn on={!phones && sound.room?.on !== false} disabled={phones} onClick={() => compare(true, sound.room?.on !== false)} title={phones ? 'Only with loudspeakers' : 'The correction of the room'}>Room</Btn>
        </div>
        {apps.scenes.length > 0 && <div className="scenes" role="group" aria-label="Scene"><span className="dim">Scene</span>{apps.scenes.map((n) => <Btn key={n} look="small" on={n === apps.activeScene} title={`Use ${n}: volumes and ducking`} onClick={() => apps.loadScene(n)}>{n}</Btn>)}</div>}
      </section>
      <section className="menu-apps" aria-label="Apps" onPointerEnter={() => setOver(true)} onPointerLeave={() => setOver(false)}><div ref={rows}>
        {!list.length && <p className="dim">{!apps.appMixer.loaded ? 'Looking for apps…' : apps.appMixer.available ? 'No app is playing.' : 'VSC cannot see the apps. Open it to find out why.'}</p>}
        {list.map(({ a, b, tabs }) => {
          const gain = apps.gainOverrides[a.id] ?? a.gain, np = apps.nowPlaying.find((n) => n.id === a.id), plays = ['full', 'mediakey', 'playpause'].includes(a.transport)
          const away = !!tabs.length && !!apps.collapsed[foldKey(a)]
          return <div key={a.id}>
            <Row icon={<Pic src={a.icon} />} name={a.name} fold={tabs.length ? { away, what: tabCount(tabs), turn: () => apps.toggleCollapsed(foldKey(a)) } : undefined} more={np && !tabs.length ? [np.title, np.artist].filter(Boolean).join(', ') : ''} bar={<Bar id={`${a.id}`} of="app" />} digits={more} gain={gain} onGain={(g) => apps.setAppGain(a.id, g)}
              muted={gain <= 0.0001} onMute={() => apps.muteApp(a.id, gain)} onPlay={plays && !tabs.length ? () => apps.appTransport(a.id, 'playpause') : undefined} />
            {b && !away && tabs.map((t) => <Row key={t.id} sub icon={<Pic src={t.icon} />} name={t.title || t.url} bar={<Bar id={tabKey(b.browser, t.id)} of="tab" />} max={1} digits={more} gain={apps.tabVolOverrides[tabKey(b.browser, t.id)] ?? t.volume}
              onGain={(g) => apps.setTabVolume(b.browser, t.id, g)} muted={t.muted} onMute={() => apps.tabCommand(b.browser, t.id, 'mute', t.muted ? 0 : 1)} onPlay={() => apps.tabCommand(b.browser, t.id, 'playpause')} />)}
          </div>
        })}
      </div></section>
      {more && out.listening && <MenuMore listening={out.listening} preset={sound.preset ?? ''} busy={busy} listen={listen} apps={apps} own={own} report={report} />}
      <footer>
        <Btn look="go" onClick={() => tell('show')}>Open VSC Engine</Btn>
        {more && <Btn disabled={busy || !out.device} title="Opens the devices again. Use this if the sound stops" onClick={restart}>Restart audio</Btn>}
        <ConfirmBtn label="Quit VSC" title="Your sound goes back to where it was before VSC" onConfirm={() => tell('quit')}>Quit</ConfirmBtn>
      </footer>
    </div>
  )
}
