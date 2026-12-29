import type React from 'react'
import { Card, Chain } from './Chain'
import Editor from './Editor'
import { baseOf, CHANGED, NONE, NO_ROOM, TAIL } from './library'
import Measured from './Measured'
import ModelSearch from './ModelSearch'
import OutputOf from './OutputOf'
import PluginPanel, { PluginCard } from './PluginPanel'
import PresetList, { SavePreset } from './PresetList'
import { Btn, Tabs } from './ui'
import { nameOfBus } from './speakerSetup'
import type { Engine, Rack, Tab } from './useEngine'
import { useStages } from './useStages'
import { UNDO_KEY } from './system'

// Everything that shapes the sound on its way to the output. On top the signal
// chain: what is loaded, and whether it is on. Below, the part that is open:
// edited by hand, or replaced by something else.

const TABS: Record<Tab, [string, string]> = {
  edit: ['Edit by hand', 'See and change the filters'],
  measured: ['Measurement', 'From a measurement of your own loudspeakers and your room'],
  database: ['Database', ''],
  presets: ['Your presets', 'What you saved yourself'],
}
const any = (r: Rack) => r.global.length + r.channels.reduce((n, c) => n + c.length, 0) > 0
const nameOf = (label: string, r: Rack) => (label === NONE || label === NO_ROOM ? 'Playing without, to compare' : baseOf(label).replace(TAIL, '') || (any(r) ? 'Filters set by hand' : 'No correction'))

export default function EqView({ e }: { e: Engine }) {
  const { phones } = e, part = phones && e.part === 'room' ? 'device' : e.part, room = part === 'room'
  const st = useStages(e, (part === 'device' || room) && e.tab === 'measured')
  const rate = e.audio.sampleRate || 48000, device = phones ? 'Headphones' : 'Loudspeaker', yours = `Search your ${phones ? 'headphones' : 'loudspeakers'}`
  const tabs = (room ? ['edit', 'measured'] : phones ? ['edit', 'database', 'presets'] : ['edit', 'measured', 'database', 'presets']) as Tab[]
  const to = (tab: Tab, text: string) => <Btn key={tab} look="small" onClick={() => e.setTab(tab)}>{text}</Btn>
  const empty: React.ReactNode = room ? to('measured', 'Load a measurement')
    : <>{!phones && to('measured', 'Load a measurement')}{to('database', yours)}</>
  const title = room ? 'Room' : device
  return (<>
    <Chain from="Your apps" label="Signal chain">
      <PluginCard e={e} chain="playback" sel={part === 'plugin'} onOpen={() => e.setPart('plugin')} />
      <Card title={device} text={nameOf(e.activePreset, e.rackOut)} mark={e.activePreset.endsWith(CHANGED) ? 'changed' : ''} sel={part === 'device'} onOpen={() => e.setPart('device')}
        stage={{ rack: e.rackOut, rate, off: e.bypassed.out, onSwitch: (on) => e.toggleBypass(!on, 'out') }} />
      {!phones && <Card title="Room" text={nameOf(e.room.label, e.rackRoom)} mark={e.room.label.endsWith(CHANGED) ? 'changed' : ''} sel={room} onOpen={() => e.setPart('room')}
        stage={{ rack: e.rackRoom, rate, off: e.bypassed.room, onSwitch: (on) => e.toggleBypass(!on, 'room') }} />}
      <Card title="Output" text={e.playsOn ? e.playsOn + (e.bus.length ? `, ${nameOfBus(e.bus)}` : '') : 'No output is open'} sel={part === 'output'} onOpen={() => e.setPart('output')} />
    </Chain>
    <Mismatch e={e} />
    {part === 'plugin' ? <PluginPanel e={e} chain="playback" /> : part === 'output' ? <section className="panel settings measure" aria-label="Output"><div><h2>Output</h2><div>
      <div className="line plays"><OutputOf e={e} mode={e.listening.now} recall /></div>
      <p className="hint">Every output keeps its own corrections for {phones ? 'headphones' : 'loudspeaker and room'}, and they come back when you choose it again. Sample rate and buffer: Settings.</p>
    </div></div></section> : <>
      <div className="tools head">
        <Tabs label={title} value={e.tab} onPick={e.setTab} from="or load" options={tabs.map((t) => [t, TABS[t][0], t === 'database' ? (phones ? 'Measured headphones from AutoEq' : 'Measured loudspeakers from Spinorama') : TABS[t][1]] as const)} />
        <div className="acts"><Btn look="plain" disabled={!any(room ? e.rackRoom : e.rackOut)} onClick={() => st.clear(room ? 'room' : 'out')} title="Takes the filters out. Undo brings them back">Remove correction</Btn>
        <Btn onClick={e.undo} disabled={!e.canUndo} title={`Undo the last change to the sound (${UNDO_KEY})`}>Undo</Btn>
        {!room && <SavePreset e={e} />}</div>
      </div>
      <div role="tabpanel" aria-label={`${title}: ${TABS[e.tab][0]}`}>
        {e.tab === 'edit' && <Editor e={e} empty={empty} />}
        {e.tab === 'measured' && <Measured e={e} st={st} part={room ? 'room' : 'device'} />}
        {e.tab === 'database' && <section className="panel pad"><ModelSearch key={e.listening.now} e={e} /></section>}
        {e.tab === 'presets' && <section className="panel pad"><PresetList e={e} /></section>}
      </div>
    </>}
  </>)
}

// The one case where it is certain that a correction is for something else: the
// loudspeakers of the Mac itself.
function Mismatch({ e }: { e: Engine }) {
  if (e.output !== 'BuiltInSpeakerDevice' || !any(e.rackOut) || e.bypassed.out) return null
  const name = baseOf(e.activePreset), at = name.indexOf(' · Spinorama')
  if (e.phones) return <div className="note" role="status">This correction is for headphones, but the loudspeakers of your Mac are playing.{' '}
    <Btn look="small" disabled={e.switching} onClick={() => e.listen('loudspeakers')}>Switch to loudspeakers</Btn></div>
  if (at < 0 || /macbook|imac|apple/i.test(name)) return null
  const own = e.lib.items.find((i) => i.info.output === e.output && i.info.places.length)
  return <div className="note" role="status">This correction is for the {name.slice(0, at)}, but the loudspeakers of your Mac are playing.{' '}
    {own && <Btn look="small" onClick={() => { e.toUse.current = { out: own.name }; e.setPart('device'); e.setTab('measured', 'device') }}>Use your measurement “{own.name}”</Btn>}</div>
}
