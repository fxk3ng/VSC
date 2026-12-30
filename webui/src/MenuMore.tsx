import { useEffect, useState, type ReactNode } from 'react'
import { get, post } from './api'
import { FormatFields, MicField, msOf } from './DeviceFields'
import { CHANGED, TAIL } from './labels'
import OutputOf from './OutputOf'
import { placed, useNews, type Own } from './sync'
import { Btn, NumField } from './ui'
import type { useApps } from './useApps'
import { useDevices } from './useDevices'
import type { Listening, ListeningState } from './useEngine'
import { keep } from './usePoll'

// What the panel shows as well after a click on the icon with the Option key held: the devices, the
// format and what else is otherwise a way into the window. It stands below the apps, so that all the
// rest is where it always is.
type Setup = { upmix?: boolean; even?: boolean }
type To = { device?: string; channel?: number; recall?: boolean }

const Line = ({ name, children }: { name: string; children: ReactNode }) => <div className="more-line"><span>{name}</span><div>{children}</div></div>

export default function MenuMore({ listening, preset, busy, listen, apps, own, report }:
  { listening: ListeningState; preset: string; busy: boolean; listen: (mode: Listening, to?: To) => void; apps: ReturnType<typeof useApps>; own: Own; report: (x: unknown) => void }) {
  const d = useDevices(false, report, () => {}, own), [presets, setPresets] = useState<string[]>([]), [setup, setSetup] = useState<Setup>({})
  const now = listening.now, many = now === 'multichannel', { ducking } = apps, wait = busy || d.switching
  const takePresets = (x: { presets?: string[] }) => setPresets(keep(x.presets ?? [])), takeSetup = (x: Setup) => setSetup(keep<Setup>({ upmix: !!x.upmix, even: !!x.even }))
  const takeRules = (x: { ducking?: typeof ducking }) => { if (x.ducking) apps.setDucking(keep(x.ducking)) }
  useNews('presets', '/api/presets', own, takePresets); useNews('speakers', '/api/speakers', own, takeSetup); useNews('settings', '/api/settings', own, takeRules)
  useEffect(() => { get('/api/presets').then(takePresets).catch(() => {}); get('/api/speakers').then(takeSetup).catch(() => {}); get('/api/settings').then(takeRules).catch(() => {}) }, [])

  const change = (patch: Setup) => {
    const was = setup
    setSetup({ ...setup, ...patch })
    own.run(post<Setup>('/api/speakers', { ...patch, ...placed() })).then((x) => { if (x.error) { setSetup(was); report(x.error) } }, (x) => { setSetup(was); report(x) })
  }
  const load = (name: string) => { own.run(post('/api/presets/load', { name, only: 'eq' })).then((x) => { if (x.error) report(x.error) }, report) }
  const loaded = presets.includes(preset) ? preset : ''

  return (
    <section className="menu-more" aria-label="More">
      <Line name="Output"><OutputOf e={{ listening, output: d.output, devices: d.devices, switching: wait, listen }} mode={now} recall brief /></Line>
      <Line name="Microphone"><MicField {...d} /></Line>
      <Line name="Format"><FormatFields audio={d.audio} busy={wait} apply={d.applyAudio} /><span className="dim" title="One buffer lasts this long. A change interrupts the sound briefly">{msOf(d.audio)} ms</span></Line>
      <Line name="EQ">
        <select className="field" aria-label="EQ preset" value={loaded} disabled={!presets.length} title="Your presets. The routing stays as it is" onChange={(x) => load(x.target.value)}>
          {!loaded && <option value="">{preset ? preset.replace(CHANGED, ', changed').replace(TAIL, '') : presets.length ? 'Your presets' : 'No presets yet'}</option>}
          {presets.map((n) => <option key={n}>{n}</option>)}
        </select>
      </Line>
      <Line name="Upmix">
        <Btn className="onoff" aria-label="Upmix" on={many && !!setup.upmix} disabled={!many} title={many ? 'Plays stereo on all loudspeakers' : 'Only in Multichannel'} onClick={() => change({ upmix: !setup.upmix })}>{many && setup.upmix ? 'On' : 'Off'}</Btn>
        <Btn on={many && !!setup.even} disabled={!many || !setup.upmix} title={many ? 'The upmix is as loud as the stereo it is made of' : 'Only in Multichannel'} onClick={() => change({ even: !setup.even })}>As loud as stereo</Btn>
      </Line>
      <Line name="Ducking">
        <Btn className="onoff" aria-label="Ducking" on={ducking.enabled} title="While an app or tab marked Master plays, everything marked Slave gets quieter" onClick={() => apps.saveDucking({ ...ducking, enabled: !ducking.enabled })}>{ducking.enabled ? 'On' : 'Off'}</Btn>
        <span className="dim">by</span><NumField label="Ducking in dB" value={Math.round(ducking.db)} min={3} max={60} step={1} digits={0} disabled={!ducking.enabled} onChange={(db) => apps.saveDucking({ ...ducking, db })} /><span className="dim">dB</span>
      </Line>
    </section>
  )
}
