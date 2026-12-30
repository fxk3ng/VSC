import { useEffect, useState } from 'react'
import { post } from './api'
import AppsView from './AppsView'
import Crash from './Crash'
import EqView from './EqView'
import { CHANGED, TAIL } from './library'
import MeasureView from './MeasureView'
import { MidiBar, MidiContext } from './midi'
import MicView from './MicView'
import { inApp } from './phone'
import { LISTEN } from './OutputOf'
import SettingsPanel from './SettingsPanel'
import SetupGuide from './SetupGuide'
import Tour from './Tour'
import { Btn } from './ui'
import SignalRouting, { PlainRouting } from './SignalRouting'
import SpeakersView from './SpeakersView'
import { inWindow, isLinux } from './system'
import { useEngine } from './useEngine'
import Zoom from './Zoom'

// The last two are not there with headphones; the others stay where they are.
const VIEWS = [['eq', 'EQ', 'Correct your headphones, your loudspeakers and the room'], ['routing', 'Routing', 'Connect and level the channels of the output'], ['apps', 'Apps', 'A volume for each app'], ['mic', 'Microphone', 'Your microphone on its way into VSC, for recording'], ['speakers', 'Loudspeakers', 'Where each loudspeaker is, the subwoofer, and more channels from stereo'], ['measure', 'Measure', 'Measure your loudspeakers, and manage the measurements']] as const

// Pulling something in a drawing must not mark the texts around it. WebKit, so also the window of
// VSC, does that in spite of pointer capture, and user-select: none on the drawing is not enough.
let pulling = false
addEventListener('pointerdown', (e) => { pulling = e.target instanceof SVGElement }, true)
for (const end of ['pointerup', 'pointercancel']) addEventListener(end, () => { pulling = false }, true)
addEventListener('selectstart', (e) => { if (pulling) e.preventDefault() })

export default function App() {
  const e = useEngine(), [tour, setTour] = useState(false)
  const { monitor, feedback, connected } = e
  // The menu of a Mac quits an app. On Linux its own window has to take the key.
  const quits = inWindow && isLinux(e.remote.platform)
  useEffect(() => {
    if (!quits) return
    const h = (k: KeyboardEvent) => { if (k.ctrlKey && !k.shiftKey && !k.altKey && k.key.toLowerCase() === 'q') { k.preventDefault(); post('/api/window', { do: 'quit' }).catch(() => {}) } }
    addEventListener('keydown', h)
    return () => removeEventListener('keydown', h)
  }, [quits])
  const open = e.devices.find((d) => d.uid === e.output), device = open && e.playsOn
  const rate = e.audio.sampleRate ? `, ${+(e.audio.sampleRate / 1000).toFixed(1)} kHz` : ''
  const state = connected ? (device ? device + rate : 'Connected') : connected === null ? 'Connecting' : e.unpaired ? 'Not paired' : 'Engine not running'
  const freq = feedback.frequency >= 1000 ? `${(feedback.frequency / 1000).toFixed(1)} kHz` : `${Math.round(feedback.frequency)} Hz`

  // In the app for Android, the bar is that of the app, and it takes the name from here.
  const alone = inApp === 'settings' && e.showSettings, name = alone ? 'Settings' : e.view === 'eq' ? 'Equalizer' : e.view === 'apps' ? 'Scenes and ducking' : VIEWS.find(([v]) => v === e.view)![1]
  useEffect(() => { if (inApp && e.loaded) document.title = `${name} · VSC` }, [name, e.loaded])

  return (<>
    {!inApp && <header className="bar">
      <h1><svg viewBox="0 0 24 16" aria-hidden="true"><path d="M1 14C6.5 14 7 3 12 3S17.5 14 23 14" /><circle cx="12" cy="3" r="2.3" /></svg>VSC</h1>
      <nav aria-label="View">
        {VIEWS.slice(0, e.phones ? 4 : 6).map(([v, name, title]) => <button type="button" className="tab" key={v} aria-current={e.view === v ? 'page' : undefined} title={title} onClick={() => e.setView(v)}>{name}</button>)}
      </nav>
      <span className="grow" />
      <div className="group" role="group" aria-label="Listen with">
        {LISTEN.map(([m, name, icon, what]) => {
          const k = e.listening[m], on = e.listening.now === m
          const plays = on ? e.playsOn : `${e.devices.find((d) => d.uid === k.device)?.name ?? k.deviceName}${k.channel ? ` ${k.channel}/${k.channel + 1}` : ''}`
          return <Btn key={m} look="icon mode" on={on} aria-label={name} disabled={e.switching} onClick={() => { if (!on) e.listen(m) }}
            title={`${on ? 'You listen with' : 'Switch to'} ${what}: ${(on ? e.activePreset : k.label).replace(TAIL, '').replace(CHANGED, ', changed') || (on || k.device ? 'own EQ' : 'nothing chosen yet')}${plays ? `, ${plays}` : ''}`}>{icon}<span>{name}</span></Btn>
        })}
      </div>
      <div className="group" role="group" aria-label="Monitor">
        <Btn on={monitor.mono} onClick={() => e.setMonitorFlag({ mono: !monitor.mono })} title="Play both channels as one">Mono</Btn>
        <Btn look="warn" on={monitor.dim} onClick={() => e.setMonitorFlag({ dim: !monitor.dim })} title="Turn the output down by 20 dB">Dim</Btn>
        <Btn look="mute" on={monitor.mute} onClick={() => e.setMonitorFlag({ mute: !monitor.mute })} title="Mute the output">Mute</Btn>
      </div>
      <Btn aria-expanded={e.showSettings} on={e.showSettings} onClick={() => e.setShowSettings((s) => !s)}>Settings</Btn>
      <span className={`state ${connected ? 'up' : connected === false ? 'down' : ''}`} role="status" title={state}><i /><span>{state}</span></span>
      <Zoom />
    </header>}

    {connected === false && e.unpaired && <div className="note bad" role="alert"><b>This device is not paired any more.</b> Open the new pairing link: on the computer that runs VSC, in Settings &gt; Other devices.</div>}
    {connected === false && !e.unpaired && <div className="note bad" role="alert"><b>The VSC engine is not running.</b> Changes made here have no effect. Open the VSC Engine app; this page reconnects by itself.</div>}
    {e.remote.notice && <div className="note" role="status">{e.remote.notice}</div>}
    {e.problem && <div className="note" role="alert">{e.problem} <Btn look="small" onClick={() => e.setProblem('')}>OK</Btn></div>}
    {open && e.pair + 1 > Math.max(2, open.channels) && <div className="note bad" role="alert"><b>No sound: {open.name} has no channels {e.pair}/{e.pair + 1} at the moment.</b> Choose others in Settings. Some devices have fewer channels at a high sample rate.</div>}
    {feedback.active && <div className="note bad" role="alert"><b>Feedback detected{feedback.frequency > 0 ? ` at ${freq}` : ''}.</b> VSC is filtering and
      limiting the output. Turn the microphone or the loudspeakers down, or move them further apart.</div>}
    {!inApp && <SetupGuide e={e} onTour={() => setTour(true)} />}
    {e.showSettings && <Crash of="settings"><SettingsPanel e={e} onTour={() => setTour(true)} /></Crash>}

    <MidiContext.Provider value={e.midi}><main hidden={alone}>
      {!alone && <Crash of={e.view}>
      {e.view === 'eq' && <EqView e={e} />}
      {e.view === 'apps' && <AppsView e={e} />}
      {e.view === 'mic' && <MicView e={e} />}
      {e.view === 'speakers' && <SpeakersView e={e} />}
      {e.view === 'measure' && <MeasureView e={e} />}
      {e.view === 'routing' && (!e.routing ? <p className="empty">Loading…</p>
        : e.bus.length ? <SignalRouting e={e} routing={e.routing} device={device ?? 'Output'} />
        : <PlainRouting e={e} routing={e.routing} device={device ?? 'Output'} />)}
      </Crash>}
    </main></MidiContext.Provider>
    {e.midi.assigning && <MidiBar m={e.midi} />}
    {tour && <Crash of="tour"><Tour e={e} onEnd={() => setTour(false)} /></Crash>}
  </>)
}
