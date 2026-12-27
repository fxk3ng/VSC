import { useEffect, useRef, useState } from 'react'
import Assistant from './Assistant'
import { baseOf, Item, measuredWith, positions, when } from './library'
import Recording from './Recording'
import { Btn, ConfirmBtn } from './ui'
import type { Engine } from './useEngine'

// Measuring loudspeakers with a microphone, with or without the assistant, and
// the list of what was measured. The engine plays and records (engine/Source/
// MeasureTool.h) and keeps the files; measure.ts does the calculations. What is
// made of a measurement is chosen in the view EQ.

export default function MeasureView({ e }: { e: Engine }) {
  const { lib } = e
  // The measurement that is open. It becomes a file with its first position.
  const [name, setName] = useState<string | null>(null)
  const device = e.devices.find((d) => d.uid === e.output)?.name ?? 'Loudspeakers'
  // Another pair of the same interface is another pair of loudspeakers.
  const here = e.output && e.pair > 1 ? `${e.output}#${e.pair}` : e.output
  const begin = () => setName(lib.free(e.pair > 1 ? `${device} ${e.pair}-${e.pair + 1}` : device))
  useEffect(() => { lib.refresh().catch(() => {}) }, [])                               // files can be put into the folder at any time

  const file = useRef<HTMLInputElement>(null), local = e.remote.local !== false
  const use = (n: string) => {
    lib.setGuide(null)
    // Of all loudspeakers: first how they work together, then the correction.
    if (lib.items.find((i) => i.name === n)?.info.who.length && e.bus.length) { e.setSetupFrom({ tab: 'measured', name: n }); e.setView('speakers'); return }
    e.toUse.current = { out: n, room: n }; e.setPart('device'); e.setTab('measured', 'device'); e.setView('eq')
  }
  const by = (label: string, i: Item) => measuredWith(baseOf(label), lib.items)?.item === i
  const used = (i: Item) => [by(e.activePreset, i) && 'loudspeaker', by(e.room.label, i) && 'room'].filter(Boolean).join(' and ')
  if (lib.guide) return <Assistant e={e} here={here} device={device} onUse={use} />
  if (name !== null) return <Recording e={e} here={here} device={device} name={name} setName={setName} onUse={use} />
  return (<>
    <div className="tools">
      <h2>Your measurements</h2><span className="grow" />
      <Btn onClick={() => file.current?.click()} title="A .vscm file, for example from another Mac">Import a file</Btn>
      <Btn onClick={begin} title="Without the assistant, straight to the positions">New measurement</Btn>
      <Btn className="go" disabled={e.numChannels < 2} onClick={() => lib.setGuide({ step: lib.stands[here]?.trials.length ? 2 : 0 })} title={e.numChannels < 2 ? 'It needs two loudspeakers' : 'Finds good places for your loudspeakers and your seat, then takes you through the measurement'}>Setup assistant</Btn>
      <input ref={file} type="file" hidden accept=".vscm" aria-label="Measurement file" onChange={(x) => { const f = x.target.files?.[0]; x.target.value = ''; if (f) lib.importFile(f) }} />
    </div>
    {lib.error && <div className="note" role="alert">{lib.error} <Btn look="small" onClick={() => lib.setError('')}>OK</Btn></div>}
    <section className="panel library" aria-label="Measurements">
      {!lib.items.length && <p className="dim">{lib.ready ? 'Nothing measured yet. The setup assistant finds good places for your loudspeakers and your seat, and then takes you through the measurement step by step.' : 'Loading…'}</p>}
      {lib.items.map((i) => (
        <div key={i.name} role="group" aria-label={i.name}>
          <div className="who"><span className="name">{i.name}{used(i) && <span className="tag use">In use: {used(i)}</span>}</span>
            <span className="dim">{[i.info.loudspeaker !== i.name && i.info.loudspeaker, positions(i.info.places.length), when(i.info.date), i.info.mic].filter(Boolean).join(', ')}</span></div>
          <div className="acts">
            <Btn disabled={!i.info.places.length || e.switching} onClick={() => use(i.name)} title="Correct loudspeaker and room with it. Each can also have its own, in EQ">Use</Btn>
            <Btn onClick={() => setName(i.name)} title="Look at it, rename it, or measure more positions">Open</Btn>
            {local && <Btn look="plain" onClick={() => lib.show(i.name)} title="To copy or back up the file">Show in Finder</Btn>}
            <ConfirmBtn look="plain" label={`Delete ${i.name}`} onConfirm={() => lib.remove(i.name)}>Delete</ConfirmBtn>
          </div>
        </div>))}
    </section>
    <p className="hint">Each measurement is one file with the recordings and everything set for it: target curve, limits, positions in use. Copy the file to use it on another Mac. Deleting a measurement leaves a correction that is in use as it is.</p>
  </>)
}
