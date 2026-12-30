import BrowserPlugin from './BrowserPlugin'
import HearMic from './HearMic'
import { MicOf } from './MicView'
import { MidiSettings } from './midi'
import OutputOf, { LISTEN } from './OutputOf'
import { FormatFields, msOf } from './DeviceFields'
import { inApp, usePhone } from './phone'
import { qrCode } from './qr'
import { Btn, Check, ConfirmBtn, CopyBtn } from './ui'
import type { Engine } from './useEngine'
import { SOURCE_URL, SUPPORT_URL } from './links'
import { post } from './api'
import { computer, inWindow, isLinux } from './system'
import Zoom from './Zoom'


// Dark on light, whatever the page looks like: some cameras cannot read it the other way round.
function QrCode({ text }: { text: string }) {
  const rows = qrCode(text)
  if (!rows) return null
  const n = rows.length + 8
  return <svg className="qr" viewBox={`0 0 ${n} ${n}`} role="img" aria-label="Pairing code" shapeRendering="crispEdges"><rect width={n} height={n} fill="#fff" />
    <path d={rows.map((r, y) => [...r.matchAll(/1+/g)].map((m) => `M${m.index + 4} ${y + 4}h${m[0].length}v1h-${m[0].length}z`).join('')).join('')} fill="#000" /></svg>
}

export default function SettingsPanel({ e, onTour }: { e: Engine; onTour: () => void }) {
  const { audio, remote } = e
  const busy = e.switching, phone = usePhone(), linux = isLinux(remote.platform)
  const quit = () => { post('/api/window', { do: 'quit' }).catch(() => {}) }
  return (
    <section className="panel settings" aria-label="Settings">
      <div>
        <h2>Output</h2>
        <div>
          {LISTEN.map(([m, name, icon, what]) => {
            const on = e.listening.now === m, gone = on && !!e.listening[m].device && e.listening[m].device !== e.output && !!e.playsOn
            return <div className="line plays" key={m}>
              <Btn on={on} disabled={busy} onClick={() => { if (!on) e.listen(m) }} title={on ? `You listen with ${what}` : `Switch to ${what}`}>{icon}{name}</Btn>
              <OutputOf e={e} mode={m} recall />
              {gone && <span className="dim">You hear {e.playsOn} meanwhile.</span>}
            </div>
          })}
          <p className="dim">{inApp ? 'They' : 'The buttons at the top'} switch between them: device, channels and EQ together.</p>
          <Btn onClick={() => e.output && e.selectOutput(e.output)} disabled={busy || !e.output} title="Opens the devices again. Use this if the sound stops">Restart audio</Btn>
          <span className="dim" role="status">{busy ? 'Restarting…' : ''}</span>
        </div>
      </div>
      <div>
        <h2>Microphone</h2>
        <div className="line">
          <MicOf e={e} />
          {e.inputUid && <HearMic e={e} />}
        </div>
      </div>
      <div>
        <h2>Format</h2>
        <div className="line">
          <FormatFields audio={audio} busy={busy} apply={e.applyAudio} />
          <span className="dim">{msOf(audio)} ms per buffer. A change interrupts the sound briefly.</span>
        </div>
      </div>
      <div>
        <h2>Browser plugin</h2>
        <div>
          <p className="dim">Gives every browser tab its own volume, mute and ducking in Apps.</p>
          <BrowserPlugin e={e} />
        </div>
      </div>
      <div>
        <h2>MIDI</h2>
        <div><MidiSettings m={e.midi} onStart={() => { e.setShowSettings(false); e.midi.start() }} /></div>
      </div>
      <div>
        <h2>Feedback</h2>
        <div className="line">
          <Check on={e.feedback.enabled} onChange={e.setFeedbackProtect} title="Finds howling between microphone and loudspeakers, filters it and limits the output">
            Protect against howling</Check>
        </div>
      </div>
      <div>
        <h2>Profiles</h2>
        <div className="line">
          <Check on={remote.autoProfiles !== false} onChange={e.setAutoProfiles} title="Each output brings back its own when you change to it">
            Remember EQ and app volumes for each output device</Check>
        </div>
      </div>
      {phone && <div><h2>Size</h2><div className="line"><Zoom /></div></div>}
      <div>
        <h2>Other devices</h2>
        <div>
          <div className="line"><Check on={remote.remote} onChange={e.setRemoteAccess} title="Off: only this computer can open these controls. On: paired devices in your network can, too.">
            Allow control from paired devices in your network</Check></div>
          {remote.remote && (remote.local === false ? <p className="dim">This device is paired with the {computer(remote.platform)}. New devices are paired on the {computer(remote.platform)} itself.</p> : <>
            <div className="pair">{remote.urls[0] && <QrCode text={remote.urls[0]} />}
              <div>
                <p>Scan the code to pair another device: with its camera, or with the app VSC Remote for Android.</p>
                <p className="dim">Or open one of these links on it. Devices without the code or a link have no access.</p>
                {remote.urls.map((u) => <div key={u} className="line"><code>{u}</code><CopyBtn text={u} /></div>)}
              </div>
            </div>
            <div className="line"><ConfirmBtn look="small" label="Unpair all devices" title="The old links stop working. Every device has to be paired again." onConfirm={e.newPairingToken}>Unpair all devices</ConfirmBtn></div>
            <p className="dim">The connection is not encrypted, so use it only in a network you trust. {linux ? `If a firewall is on, allow port ${remote.port}.` : 'If macOS asks about incoming connections, click Allow.'}</p>
          </>)}
        </div>
      </div>
      <div>
        <h2>About</h2>
        <div>
          <div className="line"><span>VSC {remote.version ?? ''}</span>{!inApp && <><Btn look="small" onClick={onTour}>Tour</Btn><Btn look="small" onClick={() => e.setShowSetup(true)}>Setup guide</Btn></>}
            <a href="/licenses.txt" target="_blank" rel="noreferrer">Licences</a><a href={SOURCE_URL} target="_blank" rel="noreferrer">Source code</a></div>
          {linux && remote.local !== false && <div className="line"><ConfirmBtn look="small" label="Quit VSC" title="Your computer plays on its own output again" onConfirm={quit}>Quit VSC</ConfirmBtn>
            <span className="dim">{inWindow ? 'Closing this window keeps the sound running.' : 'Closing this page keeps the sound running.'}</span></div>}
          {inWindow && !linux && <p className="dim">Closing this window keeps the sound running. The VSC icon in the menu bar opens it again. ⌘Q quits VSC and gives your Mac its own output back.</p>}
          <p className="dim">Free software under the GNU AGPL, version 3 or later, without any warranty.</p>
          <p className="dim">No ads, no account, no tracking. If VSC is useful to you, you can support its development.</p>
          <div className="line"><a className="btn small" href={SUPPORT_URL} target="_blank" rel="noreferrer">Support VSC on Ko-fi</a></div>
        </div>
      </div>
    </section>
  )
}
