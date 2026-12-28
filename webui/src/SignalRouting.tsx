import { useMemo, useState } from 'react'
import RoutingView, { dbToGain, type Lines, type RoutingConfig } from './RoutingView'
import { Btn, Tabs } from './ui'
import { Bus, Change, NAMES, OFF_DB, Role, wiresOf } from './speakerSetup'
import type { Engine } from './useEngine'
import WireButtons, { oneToOne, sideOfSignal, sideOfSource, toStereo } from './wires'

// Routing with a signal for each loudspeaker. It has two places then: from the apps
// into the signals or the upmix, and from the signals to the channels of the output.
const db = (gain: number) => (gain <= dbToGain(String(OFF_DB)) ? OFF_DB : Math.round(200 * Math.log10(gain)) / 10)

// Without the upmix every channel of an app has its loudspeaker. One that is not there is
// played by its neighbour, as in ControlServer::planFor.
const FILM: Role[] = ['L', 'R', 'C', 'Sub', 'Ls', 'Rs', 'Lb', 'Rb'], NEXT: Partial<Record<Role, Role[]>> = { C: ['L', 'R'], Ls: ['L'], Rs: ['R'], Lb: ['Ls'], Rb: ['Rs'] }
export const directly = (bus: Bus): boolean[][] => {
  const film = bus.includes('Tl') ? [...FILM.slice(0, 6), 'Tl', 'Tr'] as Role[] : FILM
  const plays = (r: Role): Role[] => (bus.includes(r) ? [r] : (NEXT[r] ?? []).flatMap(plays)), to = film.map(plays)
  return Array.from({ length: 16 }, (_, i) => bus.map((r) => !!r && !!to[i]?.includes(r)))
}

export default function UpmixRouting({ e, routing, device }: { e: Engine; routing: RoutingConfig; device: string }) {
  const [tab, setTab] = useState<'out' | 'in'>('out'), { state: u, change, error } = e.setup
  const at = useMemo(() => e.bus.flatMap((r, i) => (r ? [i] : [])), [e.bus])           // the signals there are, by their place in the meters
  const lines = useMemo<Record<'in' | 'out', Lines>>(() => ({ out: (m) => ({ ins: at.map((i) => m.signals?.[i] ?? 0), outs: m.outputs, master: m.outputs }), in: (m) => ({ ins: m.inputs }) }), [at])
  if (!u?.bus.length) return <p className="empty">Loading…</p>
  const many = e.listening.now === 'multichannel', upmix = many && u.upmix, fixed = many && !u.upmix

  const roles = at.map((i) => e.bus[i] as Role), names = roles.map((r): [string, string] => [r, NAMES[r]]), of = (r: Role) => u.speakers.find((s) => s.role === r)!
  const labels = e.devices.find((d) => d.uid === e.output)?.channelNames
  const outName = (c: number): [string, string] => { const n = labels?.[c - 1]; return u.outputs === 2 ? (c === 1 ? ['Left', 'Left'] : ['Right', 'Right']) : [`${c}`, n && !/^\d+$/.test(n) ? `${c}, ${n}` : `${c}`] }

  const signals: RoutingConfig = { master: routing.master, numInputs: roles.length, numOutputs: u.outs.length,
    inputs: roles.map((r) => ({ gain: of(r).level <= OFF_DB ? 0 : Math.pow(10, of(r).level / 20), phase: of(r).phase })), outputs: u.outs.map((_, o) => routing.outputs[o] ?? { gain: 1, phase: false }),
    matrix: roles.map((r) => u.outs.map((o) => of(r).wires.includes(o.channel))) }
  // One gesture changes one thing: a signal, its wires, or an output.
  const onSignals = (c: RoutingConfig) => {
    const i = c.inputs.findIndex((s, k) => s !== signals.inputs[k]), row = c.matrix.findIndex((w, k) => w.some((on, o) => on !== signals.matrix[k][o]))
    if (c.inputs !== signals.inputs && i >= 0) {
      const s = c.inputs[i], was = signals.inputs[i], speaker: NonNullable<Change['speakers']>[number] = { role: roles[i] }
      if (s.phase !== was.phase) speaker.phase = s.phase
      else speaker.level = db(s.gain)
      change({ speakers: [speaker] })
    } else if (c.matrix !== signals.matrix) {
      if (row >= 0) change({ wires: wiresOf(u, { [roles[row]]: u.outs.filter((_, o) => c.matrix[row][o]).map((o) => o.channel) }) })
    } else e.routeTo(c.master !== signals.master ? 'master' : `output ${c.outputs.findIndex((o, k) => o !== signals.outputs[k])}`,
      { ...routing, master: c.master, outputs: routing.outputs.map((o, k) => c.outputs[k] ?? o) })
  }
  const front: RoutingConfig = { ...routing, numOutputs: roles.length, matrix: (fixed ? directly(e.bus) : routing.matrix).map((r) => at.map((i) => !!r[i])) }
  const onFront = (c: RoutingConfig) => e.routeTo(c.matrix !== front.matrix ? `wire ${Date.now()}` : `source ${c.inputs.findIndex((s, k) => s !== front.inputs[k])}`,
    { ...routing, inputs: c.inputs, matrix: c.matrix === front.matrix ? routing.matrix : routing.matrix.map((r, i) => r.map((on, o) => (at.includes(o) ? c.matrix[i][at.indexOf(o)] : on))) })

  return (<>
    <div className="tools">
      <Tabs label="Routing" value={tab} onPick={setTab} options={[['out', upmix ? 'Upmix to outputs' : 'Signals to outputs', 'Where the signal of each loudspeaker plays'], ['in', upmix ? 'Apps to upmix' : 'Apps to signals', upmix ? 'What goes into the upmix' : 'What each loudspeaker gets']]} />
      <span className="grow" />
      {tab === 'out'
        ? <WireButtons now={signals.matrix} one={oneToOne(roles.length, u.outs.length)} stereo={many ? toStereo(roles.map(sideOfSignal), u.outs.length) : undefined} few={u.outs.length < roles.length}
          onPick={(w) => change({ wires: Object.fromEntries(roles.map((r, i) => [r, u.outs.filter((_, o) => w[i][o]).map((o) => o.channel)])) })} />
        : <WireButtons now={front.matrix} one={oneToOne(front.numInputs, at.length, (o) => at[o])} stereo={many ? toStereo(front.matrix.map((_, i) => sideOfSource(i)), at.length) : undefined} disabled={fixed} onPick={(matrix) => onFront({ ...front, matrix })} />}
      <Btn onClick={() => change({ wires: null })} disabled={!u.custom || tab === 'in'} title="Connect the signals as it fits this output">Reset wires</Btn>
      <Btn onClick={e.setup.undo} disabled={!e.setup.canUndo} title="Undo the last change (⌘Z)">Undo</Btn>
    </div>
    {error && <div className="note" role="alert">{error} <Btn look="small" onClick={e.setup.clearError}>OK</Btn></div>}
    {tab === 'out'
      ? <RoutingView key="signals" config={signals} onChange={onSignals} side="out" sourceTitle={upmix ? 'Signals of the upmix' : 'A signal for each loudspeaker'} destTitle={device} sources={names} outputs={u.outs.map((o) => outName(o.channel))} lines={lines.out}
        solo={{ now: u.solo ? roles.indexOf(u.solo) : -1, pick: (i) => change({ solo: u.solo === roles[i] ? null : roles[i] }) }} hint={u.outputs > u.outs.length ? 'Channels above these can be chosen in Loudspeakers.' : undefined} />
      : <RoutingView key="front" config={front} onChange={onFront} side="out" sourceTitle="VSC channels, filled by your apps" destTitle={upmix ? 'Upmix' : 'Signals'} fixed={fixed} outputs={names} lines={lines.in} strips={false}
        hint={upmix ? 'Left and right are spread over all signals. What goes to another one is added to it.' : fixed ? 'Without the upmix, each channel of an app goes to its own loudspeaker.' : 'The subwoofer gets its bass from left and right by itself.'} />}
  </>)
}

// Without: straight from the apps to left and right, or to all channels of the output.
export function PlainRouting({ e, routing, device }: { e: Engine; routing: RoutingConfig; device: string }) {
  return (<>
    <div className="tools"><span className="grow" />
      <WireButtons now={routing.matrix} one={oneToOne(routing.numInputs, routing.numOutputs)}
        onPick={(w) => e.stepRouting({ ...routing, matrix: routing.matrix.map((r, i) => r.map((on, o) => w[i]?.[o] ?? on)) })} />
      <Btn onClick={e.setup.undo} disabled={!e.setup.canUndo} title="Undo the last change (⌘Z)">Undo</Btn></div>
    <RoutingView key="out" config={routing} onChange={e.stepRouting} side="out" sourceTitle="VSC channels, filled by your apps" destTitle={device} />
  </>)
}
