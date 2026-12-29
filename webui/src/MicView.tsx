import { useState } from 'react'
import { Card, Chain } from './Chain'
import Editor from './Editor'
import HearMic from './HearMic'
import PluginPanel, { PluginCard } from './PluginPanel'
import RoutingView from './RoutingView'
import { Btn } from './ui'
import type { Engine, MicPart } from './useEngine'
import { UNDO_KEY } from './system'

export function MicOf({ e }: { e: Engine }) {
  return (<>
    <select className="field" aria-label="Microphone" value={e.inputUid} disabled={e.inputSwitching} onChange={(x) => e.selectInput(x.target.value)} style={{ width: 320 }}
      title="This input goes through the microphone EQ into VSC, for recording">
      <option value="">Off</option>
      {e.inputDevices.map((d) => <option key={d.uid} value={d.uid}>{d.name}, {d.inputChannels} channel{d.inputChannels > 1 ? 's' : ''}</option>)}
    </select>
    <span className="dim" role="status">{e.inputSwitching ? 'Switching…' : e.inputUid && !e.mic.on ? 'Goes into VSC for recording. You do not hear it.' : ''}</span>
  </>)
}

// The way of the microphone into VSC, where other apps record it. The same
// picture as for the output: a chain, and below it the part that is open.
export default function MicView({ e }: { e: Engine }) {
  const [first] = useState<MicPart>(e.inputUid || !e.loaded ? 'eq' : 'device'), part = e.micPart ?? first, setPart = e.setMicPart
  const name = e.inputDevices.find((d) => d.uid === e.inputUid)?.name, { rackIn } = e, bands = rackIn.global.length + rackIn.channels.reduce((n, c) => n + c.length, 0)
  const to = [...new Set((e.routing?.matrix ?? []).flatMap((r) => r.flatMap((on, o) => (on ? [o + 1] : []))))].sort((a, b) => a - b)
  return (<>
    <Chain from="" label="Signal chain of the microphone">
      <Card title="Microphone" text={name ?? 'Off'} sel={part === 'device'} onOpen={() => setPart('device')} />
      <Card title="Microphone EQ" text={bands ? `${bands} filter${bands > 1 ? 's' : ''} set by hand` : 'No filters'} sel={part === 'eq'} onOpen={() => setPart('eq')}
        stage={{ rack: rackIn, rate: e.audio.sampleRate || 48000, off: e.bypassed.in, onSwitch: (on) => e.toggleBypass(!on, 'in') }} />
      <PluginCard e={e} chain="recording" sel={part === 'plugin'} onOpen={() => setPart('plugin')} />
      <Card title="Recording channels" text={to.length ? `VSC channel${to.length > 1 ? 's' : ''} ${to.join(', ')}` : 'Not connected'} sel={part === 'routing'} onOpen={() => setPart('routing')} />
    </Chain>
    {!name && e.loaded && <div className="note" role="status">No microphone is selected, so these settings have no effect yet.{' '}
      {part !== 'device' && <Btn look="small" onClick={() => setPart('device')}>Choose a microphone</Btn>}</div>}
    {part === 'device' && <section className="panel settings measure" aria-label="Microphone"><div><h2>Microphone</h2><div>
      <div className="line"><MicOf e={e} /></div>
      {name && <div className="line"><HearMic e={e} /></div>}
      <p className="hint">In the app that records, choose the VSC sound device as the input.</p>
    </div></div></section>}
    {part === 'eq' && <>
      <div className="tools head"><h2>Edit by hand</h2><span className="grow" /><Btn onClick={e.undo} disabled={!e.canUndo} title={`Undo the last change (${UNDO_KEY})`}>Undo</Btn></div>
      <Editor e={e} /></>}
    {part === 'plugin' && <PluginPanel e={e} chain="recording" />}
    {part === 'routing' && <>
      <div className="tools">{name && <HearMic e={e} />}
        {name && !e.mic.on && e.mic.blocked.some((b, o) => b && e.routing?.matrix.some((r) => r[o])) && <span className="hint">Dotted lines are silent: your output plays these channels, so the microphone would howl. Use other channels to record it.</span>}
        <span className="grow" /><Btn onClick={e.micSteps.undo} disabled={!e.micSteps.canUndo} title={`Undo the last change (${UNDO_KEY})`}>Undo</Btn></div>
      {!e.routing ? <p className="empty">Loading…</p> : <RoutingView key="in" config={e.routing} onChange={e.stepRouting} side="in" blocked={e.mic.blocked}
        sourceTitle={name ?? 'No microphone'} destTitle="VSC channels, for recording" />}</>}
  </>)
}
