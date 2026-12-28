import { useEffect, useMemo, useRef, useState } from 'react'
import { average, Average, combine, Design, design, FREQS, loudness, responseOf, roomShare, STEADY, Target, toModel, Window } from './measure'
import { baseOf, BUILT_IN, centreOf, Curve, Item, measuredWith, NO_ROOM, NONE, positions, Shots, Tune, TUNE } from './library'
import { AutoEqModel, modelLabel, modelToBands } from './autoeq'
import { responseDb } from './dsp'
import { arriving, joined, subsOf, warm, wholeOf } from './bass'
import { peakDb } from './loudspeakers'
import { cutOf, NAMES, Role, Setup } from './speakerSetup'
import type { AutoEqFilter } from './autoeq'
import type { Engine } from './useEngine'

// The measured part of the signal chain. Each of the two stages can use a
// measurement of its own, for example one taken close to the loudspeaker for the
// first, and one at the seat for the room. Whatever is chosen plays at once, and
// everything that is compared plays equally loud.
//
// With a measurement of more than left and right, each loudspeaker gets filters of its
// own, and all subwoofers the same ones, so that they go on working together. The target
// curve comes on top, for all channels alike: it cannot upset the crossover.

const MAX_CURVES = 9, EVEN: Target = { slope: 0, bass: 0 }

const designs = new WeakMap<Average, Map<string, Design>>()
const designOf = (a: Average, o: Parameters<typeof design>[1]) => {
  const all = designs.get(a) ?? new Map<string, Design>(), key = JSON.stringify(o), d = all.get(key) ?? design(a, o)
  designs.set(a, all.set(key, d)); return d
}
export const middle = (c: number[]) => { let t = 0, n = 0; FREQS.forEach((f, i) => { if (f >= 300 && f <= 3000) { t += c[i]; n++ } }); return t / n }
export const plus = (...c: number[][]) => FREQS.map((_, i) => c.reduce((t, x) => t + x[i], 0))
const FEW = FREQS.filter((_, i) => i % 6 === 0), ZERO = FREQS.map(() => 0), LEVEL: Average = { db: ZERO, spread: ZERO, snr: FREQS.map(() => 99) }
// Of many loudspeakers. channels: the filters of each channel. eqs: what plays for each loudspeaker, in dB.
type Plan = Design & { channels?: AutoEqFilter[][]; eqs: number[][] }

// Left and right on their own, and both together: steady state below the split, direct sound above.
// outs: which channel of the EQ each of them is. cuts: its crossover, 0 without. subs: the channels of the subwoofers.
type Heard = { both: Average; sides: Average[]; levels: number[]; outs: number[]; cuts: number[]; subs: number[]; roles: Role[] }
const together = (direct: Average[], steady: Average[], split: number, cal?: number[]) => {
  // The spread says how much the positions differ, not left and right.
  const all = (c: Average[]) => ({ ...average(c), spread: FREQS.map((_, i) => c.reduce((t, x) => t + x.spread[i], 0) / c.length) })
  const join = (a: Average, b: Average) => { const c = combine(a, b, split); return { ...c, db: c.db.map((d, i) => d - (cal?.[i] ?? 0)) } }
  return { both: join(all(direct), all(steady)), sides: direct.map((d, k) => join(d, steady[k])), levels: direct.map((c) => middle(c.db)) }
}
function heard(shots: Shots, places: string[], win: Window, split: number, cal?: number[]): Heard | null {
  const channels = [...new Set(Object.keys(shots).map((k) => k.split(':')[1]))].sort()
  const of = (w: Window) => channels.map((ch) => places.flatMap((p) => { const x = shots[`${p}:${ch}`]; return x ? [responseOf(x, w)] : [] })).filter((c) => c.length).map(average)
  const direct = of(win), steady = of(STEADY)
  return direct.length ? { ...together(direct, steady, split, cal), outs: direct.map((_, k) => k), cuts: direct.map(() => 0), subs: [], roles: direct.map((_, k) => (k ? 'R' : 'L')) } : null
}
// The same for many: what arrives from each together with the subwoofers, as they are set up now.
// alone: from a signal on its own. The upmix sends the centre to the subwoofers 3 dB louder, as
// it took it from left and right.
function heardOf(item: Item, shots: Shots, places: string[], win: Window, split: number, u: Setup, outs: Engine['outs'], cal?: number[], alone = false): Heard | null {
  const m = wholeOf(item, shots), at = (channel: number, role: Role) => (outs.length ? outs.findIndex((o) => o.channel === channel) : role === 'L' ? 0 : role === 'R' ? 1 : -1)
  const deep = outs.length && u.subs.length ? subsOf(m.who) : [], sub = u.speakers.find((s) => s.role === 'Sub')
  const trims = deep.map((i) => u.subs.find((s) => s.channel === m.who[i].channel) ?? { level: -200, delay: 0, phase: false })
  const found = m.who.flatMap((w, i) => {
    const o = at(w.channel, w.role), s = u.speakers.find((x) => x.role === w.role), cut = deep.length ? cutOf(u, w.role) : 0
    if (w.role === 'Sub' || o < 0 || !s) return []
    const c = arriving(m, i, outs.length ? { level: s.level, distance: s.distance, phase: s.phase, cut } : { level: 0, distance: s.distance, phase: false, cut: 0 }, deep.length && sub ? { ...sub, level: sub.level + (alone && u.upmix && w.role === 'C' ? 3.01 : 0), trims } : null, win, places)
    return c ? [{ ...c, o, cut, role: w.role }] : []
  })
  return found.length ? { ...together(found.map((x) => x.direct), found.map((x) => x.steady), split, cal), outs: found.map((x) => x.o), cuts: found.map((x) => x.cut), roles: found.map((x) => x.role), subs: deep.map((i) => at(m.who[i].channel, 'Sub')).filter((o) => o >= 0) } : null
}

// While a slider moves, the calculation waits until it rests. Another measurement (key) counts at once.
function useSettled<T>(value: T, key: string, ms: number) {
  const [v, setV] = useState({ key, value })
  useEffect(() => { const t = setTimeout(() => setV({ key, value }), ms); return () => clearTimeout(t) }, [value, key, ms])
  return v.key === key ? v.value : value
}

// One measurement as a stage sees it.
function useMeasured(e: Engine, item: Item | null, split: number) {
  const { lib } = e, key = item ? `${item.name}\n${item.info.date}` : ''
  const [file, setFile] = useState<{ key: string; shots: Shots } | null>(null)
  useEffect(() => {
    if (!item) return
    let on = true
    const many = item.info.who.length > 0
    lib.shotsOf(item.name).catch(() => ({})).then(async (shots) => { if (many) await warm(shots, win, () => on); if (on) setFile({ key, shots }) })              // unreadable: an error is shown, and nothing is calculated
    return () => { on = false }
  }, [key])
  // Without a room stage the window also has to resolve the bass.
  const t = item?.info.tune ?? TUNE, cycles = split > 20 ? t.cycles : Math.max(6, t.cycles)
  const now = useMemo<Window>(() => ({ gateMs: t.gateMs, cycles }), [t.gateMs, cycles]), win = useSettled(now, key, 150)
  const shots = file && file.key === key ? file.shots : null
  const some = item?.info.places.filter((p) => !item.info.without.includes(p)) ?? [], used = some.length ? some : item?.info.places ?? []
  const cal = item?.info.cal?.db
  const many = !!item?.info.who.length, u = many ? e.setup.state : null, setup = u ? JSON.stringify([u.crossover, u.speakers, u.subs, e.outs]) : ''
  const all = useMemo(() => (!shots ? null : !many ? heard(shots, used, win, split, cal) : u ? heardOf(item, shots, used, win, split, u, e.outs, cal) : null), [shots, used.join(' '), win, split, cal, setup])
  return { item, tune: t, cycles, now, win, shots, used, cal, all, many }
}
export type Measured = ReturnType<typeof useMeasured>

// Works while `open`, that is while measurements are shown.
export function useStages(e: Engine, open: boolean) {
  const { lib } = e, idle = !open || e.phones, rate = e.audio.sampleRate || 48000
  // What a click here made play. Before that, the names of what plays tell.
  const [picked, setPicked] = useState<{ out: string | null; room: string | null }>({ out: null, room: null })
  const [chosen, setChosen] = useState<string | null>(null)                          // a curve, or 'off'
  const [chosenRoom, setChosenRoom] = useState<'on' | 'off' | null>(null)
  const find = (name: string | null) => lib.items.find((i) => i.name === name) ?? null
  // A change by hand is not undone by choosing something else: then the measurement is known, but not in use.
  const byHand = { out: baseOf(e.activePreset) !== e.activePreset, room: baseOf(e.room.label) !== e.room.label }
  const plays = { out: idle ? null : measuredWith(baseOf(e.activePreset), lib.items), room: idle ? null : measuredWith(baseOf(e.room.label), lib.items) }
  const itemA = idle ? null : find(picked.out) ?? plays.out?.item ?? null, itemB = idle ? null : find(picked.room) ?? plays.room?.item ?? null
  const split = (itemB ?? itemA)?.info.tune.split ?? TUNE.split
  const a = useMeasured(e, itemA, split), other = useMeasured(e, itemB === itemA ? null : itemB, split)
  const b: Measured = itemB && itemB === itemA ? a : other
  const seat = b.all ?? a.all                                                        // what arrives where you sit
  const loading = (!!itemA && !a.shots) || (!!itemB && !b.shots)

  // ---- one design for each curve, and one for the room that fits all of them ----
  const { from: roomFrom, roomBoost, roomBands, apart } = b.tune
  // Of many: one for each loudspeaker above its crossover, and the last one for the subwoofers below it.
  const deepest = b.all?.subs.length ? Math.max(...b.all.cuts) : 0
  const rooms = useMemo(() => {
    if (!b.all || split <= 20) return []
    const o = { stage: 'room' as const, split, target: EVEN, maxBoost: roomBoost, bands: roomBands, rate, from: roomFrom }
    if (b.many) return [...b.all.sides.map((x, k) => designOf(x, { ...o, from: Math.max(roomFrom, 0.9 * b.all!.cuts[k]) })), ...(deepest ? [designOf(b.all.both, { ...o, to: 1.1 * deepest })] : [])]
    return (apart && b.all.sides.length > 1 ? b.all.sides : [b.all.both]).map((x) => designOf(x, o))
  }, [b.all, split, apart, roomBoost, roomBands, rate, roomFrom])
  const roomOf = (side: number) => (b.many && b.all && rooms.length ? joined(b.all.cuts[side] ?? 0, rooms[side]?.eq ?? ZERO, deepest ? rooms[rooms.length - 1].eq : ZERO) : rooms[Math.min(side, rooms.length - 1)]?.eq ?? ZERO)
  // One list for all channels, or one for each of them.
  const roomLists = useMemo(() => (b.many && b.all && rooms.length ? Array.from({ length: Math.max(1, ...b.all.outs, ...b.all.subs) + 1 }, (_, o) => (b.all!.subs.includes(o) ? rooms[rooms.length - 1].filters : rooms[b.all!.outs.indexOf(o)]?.filters ?? [])) : rooms.map((d) => d.filters)), [rooms, b.all])
  const roomPre = Math.min(0, ...rooms.map((d) => d.pre))
  const roomName = itemB ? `${itemB.name}, room · measured (${positions(b.used.length)})` : ''
  // How loud it is with these filters, without and with the room stage.
  const loudWith = (eq: number[] | ((k: number) => number[])) => [false, true].map((on) => seat ? 10 * Math.log10(seat.sides.reduce((t, x, k) => { const c = typeof eq === 'function' ? eq(k) : eq; return t + 10 ** (loudness(on ? plus(c, roomOf(k)) : c, x.db) / 10) }, 0) / seat.sides.length) : 0)

  const { maxBoost, bands, from, to } = a.tune
  const curves = useMemo(() => [...BUILT_IN, ...lib.curves], [lib.curves])
  // Of many: what each loudspeaker needs to be even, whatever the target is.
  const own = useMemo(() => {
    if (!a.all || !a.many) return null
    const o = { stage: 'speaker' as const, split, target: EVEN, maxBoost, bands, rate, from, to }, { sides, outs, subs, cuts, both } = a.all
    const each = sides.map((x, k) => designOf(x, split > 20 ? o : { ...o, from: Math.max(from, 0.9 * cuts[k]) })), deep = split <= 20 && subs.length ? designOf(both, { ...o, to: 1.1 * Math.max(...cuts) }) : null
    const channels = Array.from({ length: Math.max(1, ...outs, ...subs) + 1 }, (_, i) => (subs.includes(i) ? deep?.filters ?? [] : each[outs.indexOf(i)]?.filters ?? []))
    return { each, channels, eq: each.map((d, k) => joined(cuts[k], d.eq, deep?.eq ?? ZERO)) }
  }, [a.all, split, maxBoost, bands, rate, from, to])
  const planOf = (target: Target): Plan => {
    const o = { stage: 'speaker' as const, split, target, maxBoost, bands, rate, from, to }
    if (!own) return { ...designOf(a.all!.both, o), eqs: [] }
    const shape = designOf(LEVEL, { ...o, from: 20, to: 20000 }), n = own.each.length, over = (f: (d: Design) => number) => own.each.reduce((t, d) => t + f(d), 0) / n, eqs = own.eq.map((c) => plus(c, shape.eq))
    return { ...shape, channels: own.channels, eqs, eq: plus(...eqs).map((v) => v / n), offset: shape.offset + over((d) => d.offset), before: over((d) => d.before), after: over((d) => d.after),
      range: [Math.min(...own.each.map((d) => d.range[0])), Math.max(...own.each.map((d) => d.range[1]))], limited: own.each.find((d) => d.limited)?.limited ?? null, pre: Math.min(0, ...own.channels.map((c) => -Math.ceil(peakDb([...shape.filters, ...c]) * 10 - 0.02) / 10)) }
  }
  const versions = useMemo(() => a.all && itemA && !loading ? curves.map((c) => {
    const plan = planOf(c.target)
    return { ...c, plan, loud: loudWith(own ? (k) => plan.eqs[k] ?? plan.eq : plan.eq), model: toModel(`${itemA.name}, ${c.name}`, a.used.length, plan) }
  }) : [], [a.all, seat, rooms, curves, maxBoost, bands, from, to, rate, itemA?.name, loading])
  const plain = useMemo(() => loudWith(ZERO), [seat, rooms])
  const level = Math.min(0, plain[1], ...versions.map((v) => v.plan.pre + v.loud[1]))
  const shown = versions.find((v) => v.id === a.tune.curve) ?? versions[1]

  // ---- listening ----
  const known = versions.find((v) => modelLabel(v.model) === e.activePreset), roomKnown = itemB && plays.room && !byHand.room && e.room.on
  // Of many: another crossover, level or delay since then, and what plays under this name was made for something else.
  const outdated = (rack: Engine['rackOut'], all: AutoEqFilter[], each: AutoEqFilter[][]) => each.some((c, o) => {
    const is = responseDb([...rack.global, ...(rack.channels[o] ?? [])], FEW, rate), should = responseDb(modelToBands({ f: [...all, ...c] } as AutoEqModel, () => 0), FEW, rate)
    return Math.max(...is.map((v, i) => Math.abs(v - should[i]))) > 0.5
  })
  const stale = {
    out: useMemo(() => !chosen && !!known?.plan.channels && outdated(e.rackOut, known.plan.filters, known.plan.channels), [chosen, known, e.rackOut, rate]),
    room: useMemo(() => !chosenRoom && !!roomKnown && b.many && !!rooms.length && outdated(e.rackRoom, [], roomLists), [chosenRoom, roomKnown, b.many, roomLists, e.rackRoom, rate]),
  }
  const playing = chosen ?? (stale.out ? null : known?.id ?? null)
  const roomPlays = chosenRoom ?? (roomKnown && !stale.room ? 'on' : null)
  const roomEmpty = !e.rackRoom.global.length && !e.rackRoom.channels.some((c) => c.length)
  // For the buttons. null: something else, such as filters set by hand.
  const roomShows = e.bypassed.room ? 'off' : roomPlays ?? (roomEmpty ? 'off' : null)
  const sent = useRef({ out: '', room: '' })
  const version = versions.find((v) => v.id === chosen)
  // The headroom of the room stage is always its own; the first stage does the rest of the matching.
  const heardNow = version ?? versions.find((v) => v.id === playing)
  const loud = heardNow ? heardNow.loud : playing === 'off' ? plain : loudWith(!a.many || !a.all ? responseDb(e.rackOut.global, FREQS, rate) : (k) => { const c = (o: number) => responseDb([...e.rackOut.global, ...(e.rackOut.channels[o] ?? [])], FREQS, rate); return joined(a.all!.cuts[k] ?? 0, c(a.all!.outs[k]), c(a.all!.subs[0] ?? -1)) })
  const round = (v: number) => Math.min(0, Math.floor(v * 100) / 100)
  const want = idle || loading ? {} : {
    out: chosen === 'off' || version ? { filters: version?.model.f ?? [], channels: a.many ? version?.plan.channels ?? [] : undefined, trimDb: round(level - (version?.loud ?? plain)[1]), label: version ? modelLabel(version.model) : NONE } : undefined,
    room: chosenRoom === 'on' && b.all ? { filters: roomLists, trimDb: roomPre, label: roomName }
      : chosenRoom === 'off' ? { filters: [], trimDb: round(roomPre + loud[1] - loud[0]), label: NO_ROOM } : undefined,
  }
  const wantKey = JSON.stringify(want), done = useRef({ out: '', room: '' })
  const place = `${e.listening.now} ${e.output} ${e.pair}`, nowAt = useRef(place)
  nowAt.current = place
  const latest = useRef({ place, e, want, chosen, chosenRoom, shown, roomLists, roomPre, roomName })
  if (!idle) latest.current = { place, e, want, chosen, chosenRoom, shown, roomLists, roomPre, roomName }
  // Another device changed the sound or a measurement: from here on that one calculates the filters.
  // Otherwise both would send theirs, one after the other.
  const others = `${e.takenOver} ${e.lib.takenOver}`, seen = useRef(others)
  useEffect(() => {
    if (seen.current !== others) {
      seen.current = others
      if (sent.current.out) forget('out')
      if (sent.current.room) forget('room')
      return
    }
    if (idle) return
    const { e, want } = latest.current
    // Only what is new, so that a change of one stage does not restart the other.
    const out = JSON.stringify(want.out ?? ''), room = JSON.stringify(want.room ?? '')
    const next = { out: out !== done.current.out ? want.out : undefined, room: room !== done.current.room ? want.room : undefined }
    if (!next.out && !next.room) return
    done.current = { out: want.out ? out : done.current.out, room: want.room ? room : done.current.room }
    const first = !!(next.out && !sent.current.out) || !!(next.room && !sent.current.room)      // comparing is one step for Undo
    if (next.out) sent.current.out = next.out.label
    if (next.room) sent.current.room = next.room.label
    e.swapCorrection(next, first)
  }, [wantKey, others])
  const forget = (stage: 'out' | 'room') => {
    sent.current[stage] = ''; done.current[stage] = ''
    setPicked((p) => ({ ...p, [stage]: null })); if (stage === 'out') setChosen(null); else setChosenRoom(null)
  }
  // Something else took over: undo, a preset, the database, or a change by hand.
  useEffect(() => { if (sent.current.out && e.activePreset !== sent.current.out) forget('out') }, [e.activePreset])
  useEffect(() => { if (sent.current.room && e.room.label !== sent.current.room) forget('room') }, [e.room.label])
  const was = useRef(place)
  useEffect(() => { if (was.current !== place) { was.current = place; forget('out'); forget('room') } }, [place])
  // Playing without a correction is for comparing. Afterwards the correction is there again, switched off:
  // that sounds the same, only no longer turned down.
  const settle = () => {
    const { e, chosen, chosenRoom, shown, roomLists, roomPre, roomName } = latest.current
    const out = chosen === 'off' || e.activePreset === NONE, room = chosenRoom === 'off' || e.room.label === NO_ROOM
    if ((!out && !room) || latest.current.place !== nowAt.current) return              // it was switched elsewhere
    latest.current = { ...latest.current, chosen: null, chosenRoom: null, e: { ...e, activePreset: out ? '' : e.activePreset, room: room ? { ...e.room, label: '' } : e.room } }
    forget('out'); forget('room')
    e.swapCorrection({
      out: !out ? undefined : shown ? { filters: shown.model.f, channels: shown.plan.channels, trimDb: shown.model.pre, label: modelLabel(shown.model), on: false } : { filters: [], trimDb: 0, label: '' },
      room: !room ? undefined : roomLists.length ? { filters: roomLists, trimDb: roomPre, label: roomName, on: false } : { filters: [[]], trimDb: 0, label: '' },
    }, false)
  }
  useEffect(() => {
    if (idle) return
    e.settle.current = settle
    return () => { e.settle.current = null; settle() }
  }, [idle])

  // ---- choosing ----
  // What plays follows every change.
  const follow = () => {
    if (playing) { setPicked((p) => ({ ...p, out: itemA?.name ?? null })); setChosen(playing) }
    if (roomPlays) { setPicked((p) => ({ ...p, room: itemB?.name ?? null })); setChosenRoom(roomPlays) }
  }
  const use = (to: { out?: string; room?: string }) => {
    follow()                                                                         // the split may be another one now
    if (to.out) { setPicked((p) => ({ ...p, out: to.out! })); const c = find(to.out)?.info.tune.curve; setChosen(curves.some((x) => x.id === c) ? c! : 'neutral') }
    if (to.room) { setPicked((p) => ({ ...p, room: to.room! })); setChosenRoom('on') }
  }
  const pick = (id: string) => {
    if (!itemA) return
    if (e.bypassed.out) e.toggleBypass(false, 'out')
    follow(); setPicked((p) => ({ ...p, out: itemA.name })); setChosen(id)
    if (id !== 'off') lib.change(itemA.name, { tune: { curve: id } })
  }
  // Without a choice of its own, the room uses the measurement of the loudspeaker.
  const pickRoom = (on: boolean) => {
    const item = itemB ?? itemA
    if (!item) return
    if (e.bypassed.room) e.toggleBypass(false, 'room')
    follow(); setPicked((p) => ({ ...p, room: item.name })); setChosenRoom(on ? 'on' : 'off')
  }
  const clear = (stage: 'out' | 'room') => {
    forget(stage)
    if (stage === 'out') e.clearStage('out'); else e.clearStage('room')
  }
  const tune = (stage: 'out' | 'room', patch: Partial<Tune>) => {
    const item = stage === 'out' ? itemA : itemB
    if (item) lib.change(item.name, { tune: patch })
    // Where one stage ends and the other begins is the same for both.
    const twin = stage === 'out' ? itemB : itemA
    if (patch.split !== undefined && twin && twin !== item) lib.change(twin.name, { tune: { split: patch.split } })
    follow()
  }
  const leaveOut = (m: Measured, place: string) => {
    if (!m.item) return
    const { without } = m.item.info
    lib.change(m.item.name, { without: without.includes(place) ? without.filter((x) => x !== place) : [...without, place] }); follow()
  }

  // Asked for in another view, such as "Use" at a measurement.
  useEffect(() => { const to = e.toUse.current; if (to && !idle && lib.ready && !e.switching) { e.toUse.current = null; use(to) } }, [idle, lib.ready, e.switching])

  // ---- changing a curve ----
  const freeName = (base: string) => { const stem = base.replace(/ \d+$/, ''); let n = 2; while (curves.some((c) => c.name === `${stem} ${n}`)) n++; return `${stem} ${n}` }
  const add = (patch: Partial<Target> = {}) => {
    if (!shown || !itemA) return
    const c: Curve = { id: `own${Date.now()}`, name: freeName(shown.name), target: { ...shown.target, ...patch } }
    lib.saveCurves([...lib.curves, c]); lib.change(itemA.name, { tune: { curve: c.id } }); follow(); if (playing === shown.id) setChosen(c.id)
  }
  const mine = lib.curves.some((c) => c.id === shown?.id), full = curves.length >= MAX_CURVES
  const edit = (patch: Partial<Curve>) => { lib.saveCurves(lib.curves.map((c) => (c.id === shown?.id ? { ...c, ...patch } : c))); follow() }
  // The built-in ones stay as they are, so there is always something to compare with.
  const aim = (patch: Partial<Target>) => { if (shown) (mine ? edit({ target: { ...shown.target, ...patch } }) : add(patch)) }
  const removeCurve = () => {
    if (!itemA || !shown) return
    lib.saveCurves(lib.curves.filter((c) => c.id !== shown.id)); lib.change(itemA.name, { tune: { curve: 'neutral' } }); follow(); if (playing === shown.id) setChosen('neutral')
  }

  // Below the split: how far the strongest resonance stands out, before and after.
  const roomViews = !b.all ? [] : rooms.map((d, k) => {
    const n = b.all!.sides.length, x = b.many || (apart && n > 1) ? b.all!.sides[k] ?? b.all!.both : b.all!.both, bass = x.db.map((v) => v - d.offset)
    const top = (c: number[]) => FREQS.reduce((m, f, i) => (f >= d.range[0] && f <= d.range[1] && roomShare(f, split) > 0.5 && c[i] > c[m] ? i : m), FREQS.findIndex((f) => f >= d.range[0]))
    const after = plus(bass, b.many && k < n ? roomOf(k) : d.eq), i = top(bass)
    return { name: b.many ? NAMES[b.all!.roles[k] ?? 'Sub'] : rooms.length < 2 ? '' : k ? 'Right' : 'Left', d, bass, after, spread: x.spread, at: FREQS[i], high: bass[i], left: after[top(after)] }
  })

  // ---- the check: the same sweep again, through the filters ----
  // Compared with the measurement at the seat, at the same position.
  const inUse = JSON.stringify([itemA?.name, itemB?.name, shown?.plan.filters, shown?.plan.channels, roomLists])
  const atSeat = itemB ? b : a, centre = centreOf(atSeat.item?.info.places ?? [])
  const canCheck = !!shown && !!centre && playing === shown.id && !e.bypassed.out && (itemB ? roomShows === 'on' : roomEmpty)
  const compare = (shots: Shots) => {
    if (!shown || !atSeat.shots) return null
    const u = e.setup.state, now = heard(shots, [centre], atSeat.win, split, atSeat.cal), then = !atSeat.many ? heard(atSeat.shots, [centre], atSeat.win, split, atSeat.cal) : u && heardOf(atSeat.item!, atSeat.shots, [centre], atSeat.win, split, u, e.outs, atSeat.cal, true)
    if (!now || !then || now.sides.length !== then.sides.length) return null
    const { plan } = shown, inRoom = now.sides.map((_, k) => roomOf(k)), diffs = now.sides.map((c, k) => c.db.map((d, i) => d - then.sides[k].db[i] - (plan.eqs[k] ?? plan.eq)[i] - inRoom[k][i]).filter((_, i) => FREQS[i] >= plan.range[0] && FREQS[i] <= plan.range[1]))
    const means = diffs.map((c) => c.reduce((x, y) => x + y, 0) / c.length)
    return { db: now.both.db, shift: means.reduce((x, y) => x + y, 0) / means.length,
      off: Math.sqrt(diffs.reduce((t, c, k) => t + c.reduce((x, y) => x + (y - means[k]) ** 2, 0) / c.length, 0) / diffs.length) }
  }
  // Averaged over left and right, as the plot of the loudspeaker shows it.
  const roomEq = rooms.length && b.all ? b.all.sides.reduce((t, _, k) => plus(t, roomOf(k)), ZERO).map((d) => d / b.all!.sides.length) : null

  return { a, b, split, loading, versions, shown, curves, heard: e.bypassed.out ? 'off' : playing, roomShows, rooms, roomOf, stale, roomViews, roomEq, signals: atSeat.many ? atSeat.all?.roles ?? [] : null, mine, full, byHand,
    use, pick, pickRoom, clear, tune, leaveOut, add, edit, aim, removeCurve, inUse, canCheck, centre, compare }
}
export type Stages = ReturnType<typeof useStages>
