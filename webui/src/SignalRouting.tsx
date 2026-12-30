import { useMemo, useState } from 'react'
import RoutingView, { dbToGain, type Lines, type RoutingConfig } from './RoutingView'
import { Btn, Tabs } from './ui'
import { Change, NAMES, OFF_DB, Role, wiresOf } from './speakerSetup'
import type { Engine } from './useEngine'
import WireButtons, { oneToOne, sideOfSignal, sideOfSource, toStereo } from './wires'
import SourceBar, { MixTable } from './SourceBar'
import { shortOf, SOURCE_NAMES, SourceState } from './useSource'
import { UNDO_KEY } from './system'

// Routing with a signal for each loudspeaker. It has two places then: from the apps
// into the signals or the upmix, and from the signals to the channels of the output.
const db = (gain: number) => (gain <= dbToGain(String(OFF_DB)) ? OFF_DB : Math.round(200 * Math.log10(gain)) / 10)

// A source with a format has a mix instead of wires, each with a level.
const ROLES = Object.entries(SOURCE_NAMES).map(([r, name]) => [r, shortOf(r), name] as const)
const carries = (s: SourceState) => s.channels.map((r, i): [string, string] => [`${i + 1}`, r ? `Channel ${i + 1}, ${SOURCE_NAMES[r]}` : `Channel ${i + 1}`])
const BY_FORMAT = 'The input format connects them'

export default function UpmixRouting({ e, routing, device }: { e: Engine; routing: RoutingConfig; device: string }) {
  const [tab, setTab] = useState<'out' | 'in'>('out'), { state: u, change, error } = e.setup
  const at = useMemo(() => e.bus.flatMap((r, i) => (r ? [i] : [])), [e.bus])           // the signals there are, by their place in the meters
  const lines = useMemo<Record<'in' | 'out', Lines>>(() => ({ out: (m) => ({ ins: at.map((i) => m.signals?.[i] ?? 0), outs: m.outputs, master: m.outputs }), in: (m) => ({ ins: m.inputs }) }), [at])
  if (!u?.bus.length) return <p className="empty">Loading…</p>
  const many = e.listening.now === 'multichannel', upmix = many && u.upmix, src = e.source.state, said = e.source.said, fixed = many && !u.upmix && !said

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
  const front: RoutingConfig = { ...routing, numOutputs: roles.length, matrix: src?.mixes ? src.mix.map((r) => at.map((i) => r[i] != null)) : routing.matrix.map((r) => at.map((i) => !fixed && !!r[i])) }
  const onFront = (c: RoutingConfig) => {
    if (!src?.mixes || c.matrix === front.matrix) return onWires({ ...c, matrix: src?.mixes ? front.matrix : c.matrix })
    const i = c.matrix.findIndex((r, k) => r.some((on, o) => on !== front.matrix[k][o])), o = i < 0 ? -1 : c.matrix[i].findIndex((on, k) => on !== front.matrix[i][k]), from = src.channels[i]
    if (from && o >= 0) e.source.change({ level: { from, to: roles[o], db: c.matrix[i][o] ? 'usual' : null } })
  }
  const onWires = (c: RoutingConfig) => e.routeTo(c.matrix !== front.matrix ? `wire ${Date.now()}` : `source ${c.inputs.findIndex((s, k) => s !== front.inputs[k])}`,
    { ...routing, inputs: c.inputs, matrix: c.matrix === front.matrix ? routing.matrix : routing.matrix.map((r, i) => r.map((on, o) => (at.includes(o) ? c.matrix[i][at.indexOf(o)] : on))) })

  return (<>
    <SourceBar e={e} />
    <div className="tools">
      <Tabs label="Routing" value={tab} onPick={setTab} options={[['out', upmix ? 'Upmix to outputs' : 'Signals to outputs', 'Where the signal of each loudspeaker plays'], ['in', upmix && !said ? 'Apps to upmix' : 'Apps to signals', upmix && !said ? 'What goes into the upmix' : 'What each loudspeaker gets']]} />
      <span className="grow" />
      {tab === 'out'
        ? <WireButtons now={signals.matrix} one={oneToOne(roles.length, u.outs.length)} stereo={many ? toStereo(roles.map(sideOfSignal), u.outs.length) : undefined} few={u.outs.length < roles.length}
          onPick={(w) => change({ wires: Object.fromEntries(roles.map((r, i) => [r, u.outs.filter((_, o) => w[i][o]).map((o) => o.channel)])) })} />
        : <WireButtons now={front.matrix} one={oneToOne(front.numInputs, at.length, (o) => at[o])} stereo={many ? toStereo(front.matrix.map((_, i) => sideOfSource(i)), at.length) : undefined} disabled={fixed || said} why={said ? BY_FORMAT : undefined} onPick={(matrix) => onWires({ ...front, matrix })} />}
      <Btn onClick={() => change({ wires: null })} disabled={!u.custom || tab === 'in'} title="Connect the signals as it fits this output">Reset wires</Btn>
      <Btn onClick={e.setup.undo} disabled={!e.setup.canUndo} title={`Undo the last change (${UNDO_KEY})`}>Undo</Btn>
    </div>
    {error && <div className="note" role="alert">{error} <Btn look="small" onClick={e.setup.clearError}>OK</Btn></div>}
    {tab === 'out'
      ? <RoutingView key="signals" config={signals} onChange={onSignals} side="out" sourceTitle={upmix ? 'Signals of the upmix' : 'A signal for each loudspeaker'} destTitle={device} sources={names} speakers={roles} outputs={u.outs.map((o) => outName(o.channel))} lines={lines.out}
        solo={{ now: u.solo ? roles.indexOf(u.solo) : -1, pick: (i) => change({ solo: u.solo === roles[i] ? null : roles[i] }) }} hint={u.outputs > u.outs.length ? 'Channels above these can be chosen in Loudspeakers.' : undefined} />
      : <RoutingView key="front" config={front} onChange={onFront} side="out" sourceTitle="VSC channels, filled by your apps" destTitle={upmix && !said ? 'Upmix' : 'Signals'} fixed={fixed} outputs={names} lines={lines.in} strips={false}
        sources={said ? carries(src!) : undefined} levels={said ? src!.mix.map((r) => at.map((i) => r[i])) : undefined} roles={said ? { now: src!.channels, all: ROLES, pick: (index, role) => e.source.change({ channel: { index, role } }) } : undefined}
        hint={said ? undefined : upmix ? 'Left and right are spread over all signals. What goes to another one is added to it.' : fixed ? 'Without the upmix, each channel of an app goes to its own loudspeaker.' : 'The subwoofer gets its bass from left and right by itself.'} />}
    {tab === 'in' && said && <MixTable s={src!} change={e.source.change} />}
  </>)
}

// Without: straight from the apps to left and right, or to all channels of the output.
export function PlainRouting({ e, routing, device }: { e: Engine; routing: RoutingConfig; device: string }) {
  const src = e.source.state, said = e.source.said && !!src?.mixes, wires = routing.matrix
  // The mix goes to left and right, and from there where the wires of the first two channels lead.
  const none = !wires[0]?.some(Boolean) && !wires[1]?.some(Boolean), sides = (o: number) => [0, 1].filter((k) => (none ? k === o : wires[k]?.[o]))
  const levels = said ? src!.mix.map((r) => (wires[0] ?? []).map((_, o) => { const on = sides(o).flatMap((k) => r[k] ?? []); return on.length ? Math.max(...on) : null })) : undefined
  const config = levels ? { ...routing, matrix: levels.map((r) => r.map((x) => x !== null)) } : routing
  const onChange = (c: RoutingConfig) => {
    if (!levels || c.matrix === config.matrix) return e.stepRouting({ ...c, matrix: levels ? wires : c.matrix })
    const i = c.matrix.findIndex((r, k) => r.some((on, o) => on !== config.matrix[k][o])), o = i < 0 ? -1 : c.matrix[i].findIndex((on, k) => on !== config.matrix[i][k]), from = src!.channels[i]
    if (from && o >= 0) for (const k of sides(o)) e.source.change({ level: { from, to: 'LR'[k], db: c.matrix[i][o] ? 'usual' : null } })
  }
  return (<>
    <SourceBar e={e} />
    <div className="tools"><span className="grow" />
      <WireButtons now={config.matrix} one={oneToOne(routing.numInputs, routing.numOutputs)} disabled={said} why={BY_FORMAT}
        onPick={(w) => e.stepRouting({ ...routing, matrix: wires.map((r, i) => r.map((on, o) => w[i]?.[o] ?? on)) })} />
      <Btn onClick={e.setup.undo} disabled={!e.setup.canUndo} title={`Undo the last change (${UNDO_KEY})`}>Undo</Btn></div>
    <RoutingView key="out" config={config} onChange={onChange} side="out" sourceTitle="VSC channels, filled by your apps" destTitle={device}
      sources={said ? carries(src!) : undefined} levels={levels} roles={said ? { now: src!.channels, all: ROLES, pick: (index, role) => e.source.change({ channel: { index, role } }) } : undefined} />
    {said && <MixTable s={src!} change={e.source.change} />}
  </>)
}
