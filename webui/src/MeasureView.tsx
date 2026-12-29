import { useEffect, useRef, useState } from 'react'
import Assistant, { useIdea } from './Assistant'
import Furniture, { useReverb } from './Furniture'
import { baseOf, Item, measuredWith, positions, Stand, when } from './library'
import type { Shot } from './measure'
import { ROOM } from './placement'
import Recording from './Recording'
import { Btn, ConfirmBtn } from './ui'
import type { Engine } from './useEngine'
import { isLinux } from './system'

// Measuring loudspeakers with a microphone, with or without the assistant, and
// the list of what was measured. The engine plays and records (engine/Source/
// MeasureTool.h) and keeps the files; measure.ts does the calculations. What is
// made of a measurement is chosen in the view EQ.

// What a stored measurement says about the room.
function Sounds({ e, item, onClose }: { e: Engine; item: Item; onClose: () => void }) {
  const { lib } = e, { name, info } = item, [shots, setShots] = useState<Shot[] | null>(null), times = useReverb(shots), other = Object.values(lib.stands)[0]?.room
  // Without a drawing nothing is stored, or the assumed room would become yours.
  const [tried, setTried] = useState<Stand['things']>(), known = lib.stands[info.output] ?? lib.stands[''] ?? (other && { room: other, place: null, trials: [] }), stand: Stand = known ?? { room: ROOM, place: null, trials: [], things: tried }, { idea } = useIdea(stand.room)
  useEffect(() => { let on = true; lib.shotsOf(name).then((x) => on && setShots(Object.values(x)), () => on && onClose()); return () => { on = false } }, [name])
  return (<>
    <div className="tools head"><h2>{name}: furniture</h2><span className="acts"><Btn onClick={onClose}>Close</Btn></span></div>
    {!known && <div className="note">The size of your room is not known, so this is for 5 × 4 m. <Btn look="small" onClick={() => lib.setGuide({ step: 0 })}>Draw the room</Btn></div>}
    <section className="panel settings measure" aria-label="Furniture">{times ? <Furniture times={times} of={`${name} ${info.date}`} stand={{ ...stand, place: stand.place ?? idea }} put={(things) => (known ? lib.setStand(info.output, { ...stand, things }) : setTried(things))} /> : <p role="status">Calculating…</p>}</section>
  </>)
}

export default function MeasureView({ e }: { e: Engine }) {
  const { lib } = e
  // The measurement that is open. It becomes a file with its first position.
  const [name, setName] = useState<string | null>(null), [room, setRoom] = useState<string | null>(null), about = lib.items.find((i) => i.name === room)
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
  if (about) return <Sounds e={e} item={about} onClose={() => setRoom(null)} />
  return (<>
    <div className="tools">
      <h2>Your measurements</h2><span className="grow" />
      <Btn onClick={() => file.current?.click()} title="A .vscm file, for example from another computer">Import a file</Btn>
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
            <Btn disabled={!i.info.places.length} onClick={() => setRoom(i.name)} title="How long the room goes on sounding, and which furniture helps">Furniture</Btn>
            {local && <Btn look="plain" onClick={() => lib.show(i.name)} title="To copy or back up the file">{isLinux(e.remote.platform) ? 'Show file' : 'Show in Finder'}</Btn>}
            <ConfirmBtn look="plain" label={`Delete ${i.name}`} onConfirm={() => lib.remove(i.name)}>Delete</ConfirmBtn>
          </div>
        </div>))}
    </section>
    <p className="hint">Each measurement is one file, with the recordings and your settings for it. Copy it to use it on another computer. A correction in use stays when its measurement is deleted.</p>
  </>)
}
