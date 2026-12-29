import type React from 'react'
import { useState } from 'react'
import { post } from './api'
import { isLinux } from './system'
import { TourOffer } from './Tour'
import { Btn } from './ui'
import { keep, usePoll } from './usePoll'
import type { Engine } from './useEngine'

type Setup = { device: string; microphone: 'granted' | 'denied' | 'undecided'; selected: boolean; status: string }
const PANE = 'x-apple.systempreferences:com.apple.'
const stored = () => { try { return localStorage.getItem('vsc.setup') === 'done' } catch { return false } }
const store = () => { try { localStorage.setItem('vsc.setup', 'done') } catch { /* asked again next time */ } }

// Shown until everything is set up once. Later it comes back only if something
// that VSC cannot work without is missing.
export default function SetupGuide({ e, onTour }: { e: Engine; onTour: () => void }) {
  const [setup, setSetup] = useState<Setup | null>(null)
  const [hidden, setHidden] = useState(false)
  const [done, setDone] = useState(stored)
  const onMac = e.connected === true && e.remote.local !== false, linux = isLinux(e.remote.platform)
  usePoll<Setup>('/api/setup', 2000, onMac, (d) => {
    if (!d.microphone) return
    setSetup(keep<Setup | null>(d))
    if (d.device && d.microphone === 'granted' && d.selected) { store(); setDone(true) }
  })
  if (!onMac || !setup) return null
  const ready = !!setup.device && setup.microphone === 'granted'
  if (!e.showSetup && (hidden || (done && ready))) return ready ? <TourOffer onStart={onTour} /> : null

  const close = () => { setHidden(true); e.setShowSetup(false); if (ready) store() }
  const step = (ok: boolean, title: string, body: React.ReactNode) => (
    <li className={ok ? 'ok' : ''}><b>{title}</b><span className="sr">{ok ? ': done' : ': to do'}</span><div className="line">{body}</div></li>
  )
  return (
    <section className="panel settings guide" aria-label="Setup guide">
      <div className="line"><h2 className="grow">Set up VSC</h2><Btn onClick={close}>{ready && setup.selected ? 'Done' : 'Hide'}</Btn></div>
      <ol>
        {step(!!setup.device, 'Virtual sound device', setup.device
          ? <span className="dim">{setup.device} {linux ? 'is ready.' : 'is installed.'}</span>
          : linux ? <span>VSC cannot reach PipeWire, the sound service that it needs. Install or start it, then open VSC again.</span>
            : <span>Not found. Run the VSC installer again with “Sound device” selected, or install BlackHole 16ch.</span>)}
        {!linux && step(setup.microphone === 'granted', 'Permission to receive sound', setup.microphone === 'granted'
          ? <span className="dim">Allowed.</span>
          : setup.microphone === 'undecided' ? <span>macOS is asking now: click Allow. It says “microphone”, but VSC only listens to its own sound device until you choose a microphone.</span>
            : <><span>Switch on VSC Engine in this list, then quit VSC and open it again.</span><a className="btn" href={PANE + 'preference.security?Privacy_Microphone'}>Open Microphone settings</a></>)}
        {step(!!e.output, 'Where you want to hear it', <>
          <select className="field" aria-label="Loudspeakers or headphones" value={e.output} disabled={e.switching || !e.devices.length} onChange={(x) => e.selectOutput(x.target.value)}>
            {!e.output && <option value="">Choose loudspeakers or headphones</option>}
            {e.devices.map((d) => <option key={d.uid} value={d.uid}>{d.name}</option>)}
          </select></>)}
        {step(setup.selected, 'Send the sound to VSC', setup.selected
          ? <span className="dim">{setup.device} is the output of your {linux ? 'computer' : 'Mac'}.</span>
          : linux ? <><span>Then every app plays through VSC. When you quit VSC, your old output is back.</span><Btn look="go" disabled={!setup.device} onClick={() => { post('/api/setup/output', {}).catch(() => {}) }}>Use VSC as the output</Btn></>
          : <><span>In the Sound settings, choose {setup.device || 'VSC 16ch'} as the output.</span><a className="btn" href={PANE + 'Sound-Settings.extension'}>Open Sound settings</a></>)}
      </ol>
      {!linux && <p className="dim">For a volume per app, macOS also asks to let VSC record system audio. Click Allow. You can change it later under
        Privacy &amp; Security → Screen &amp; System Audio Recording.</p>}
    </section>
  )
}
