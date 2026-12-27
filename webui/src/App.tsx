import AppsView from './AppsView'
import EqView from './EqView'
import { CHANGED, TAIL } from './library'
import MeasureView from './MeasureView'
import MicView from './MicView'
import { LISTEN } from './OutputOf'
import RoutingView from './RoutingView'
import SettingsPanel from './SettingsPanel'
import SetupGuide from './SetupGuide'
import { Btn } from './ui'
import SignalRouting from './SignalRouting'
import SpeakersView from './SpeakersView'
import { useEngine } from './useEngine'
import Zoom from './Zoom'

// The last two are not there with headphones; the others stay where they are.
const VIEWS = [['eq', 'EQ', 'What corrects your headphones, your loudspeakers and the room'], ['routing', 'Routing', 'Connect and level the channels of the output'], ['apps', 'Apps', 'A volume for each app'], ['mic', 'Microphone', 'Your microphone on its way into VSC, for recording'], ['speakers', 'Loudspeakers', 'Where each loudspeaker is, the subwoofer, and more channels from stereo'], ['measure', 'Measure', 'Measure your loudspeakers, and look after the measurements']] as const

export default function App() {
  const e = useEngine()
  const { monitor, feedback, connected } = e
  const open = e.devices.find((d) => d.uid === e.output), device = open && e.playsOn
  const rate = e.audio.sampleRate ? `, ${+(e.audio.sampleRate / 1000).toFixed(1)} kHz` : ''
  const state = connected ? (device ? device + rate : 'Connected') : connected === null ? 'Connecting' : 'Engine not running'
  const freq = feedback.frequency >= 1000 ? `${(feedback.frequency / 1000).toFixed(1)} kHz` : `${Math.round(feedback.frequency)} Hz`

  return (<>
    <header className="bar">
      <h1>VSC</h1>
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
    </header>

    {connected === false && <div className="note bad" role="alert"><b>The VSC engine is not running.</b> Changes made here have no effect. Open the VSC Engine app; this page reconnects by itself.</div>}
    {e.remote.notice && <div className="note" role="status">{e.remote.notice}</div>}
    {e.listenError && <div className="note" role="alert">{e.listenError} <Btn look="small" onClick={() => e.setListenError('')}>OK</Btn></div>}
    {open && e.pair + 1 > Math.max(2, open.channels) && <div className="note bad" role="alert"><b>No sound: {open.name} has no channels {e.pair}/{e.pair + 1} at the moment.</b> VSC does not use other ones by itself. Choose them in Settings, or a lower sample rate if the device has fewer channels at this one.</div>}
    {feedback.active && <div className="note bad" role="alert"><b>Feedback detected{feedback.frequency > 0 ? ` at ${freq}` : ''}.</b> VSC is filtering and
      limiting the output. Turn the microphone or the speakers down, or move them further apart.</div>}
    <SetupGuide e={e} />
    {e.showSettings && <SettingsPanel e={e} />}

    <main>
      {e.view === 'eq' && <EqView e={e} />}
      {e.view === 'apps' && <AppsView e={e} />}
      {e.view === 'mic' && <MicView e={e} />}
      {e.view === 'speakers' && <SpeakersView e={e} />}
      {e.view === 'measure' && <MeasureView e={e} />}
      {e.view === 'routing' && (!e.routing ? <p className="empty">Loading…</p>
        : e.bus.length ? <SignalRouting e={e} routing={e.routing} device={device ?? 'Output'} />
        : <RoutingView key="out" config={e.routing} onChange={(c) => { e.setup.forget(); e.pushRouting(c) }} side="out" sourceTitle="VSC channels, filled by your apps" destTitle={device ?? 'Output'} />)}
    </main>
  </>)
}
