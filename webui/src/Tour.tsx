import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { inWindow, isLinux } from './system'
import { Btn } from './ui'
import type { Engine } from './useEngine'

// A walk through the real page. A light rests on one part at a time, and that part works:
// it can be tried at once. Everything else waits until the end.

type Step = {
  id: string
  at: string                                                // what it is about, as a selector
  title: string
  text: string
  go?: (e: Engine) => void                                  // opens the view it is in
  task?: string                                             // something to try ...
  did?: (e: Engine, was: Engine) => boolean                 // ... whether it was, compared with the beginning of the step ...
  nice?: string                                             // ... and what to say then
  back?: (e: Engine, was: Engine) => void                   // leaves no trace of it
  undo?: boolean
}
const eq = (tab: 'edit' | 'database') => (e: Engine) => { e.setView('eq'); e.setPart('device'); e.setTab(tab, 'device') }

export function stepsFor(e: Engine): Step[] {
  const what = e.phones ? 'headphones' : 'loudspeakers', bands = e.rackOut.global.length > 0, filled = bands || e.rackOut.channels.some((c) => c.length)
  const all: (Step | false)[] = [
    { id: 'chain', at: 'main .chain', go: eq('edit'), title: 'The way of your sound', text: `From your apps on the left to your ${what} on the right. A click on a card opens it below.`,
      task: 'Open another card.', did: (x) => x.view === 'eq' && x.part !== 'device', nice: 'That is how you get to every part of it.' },
    { id: 'listen', at: '[aria-label="Listen with"]', title: 'Headphones or loudspeakers', text: `One click changes the output and brings back the correction that belongs to it.${e.phones ? ' With loudspeakers, there are two more views: Loudspeakers and Measure.' : ''}` },
    { id: 'database', at: 'main .search', go: eq('database'), title: `Made for your ${what}`, text: `${e.phones || e.speakers.models.length ? 'Type' : 'Load the list once, then type'} the name of your model and choose it. You hear the difference at once.` },
    { id: 'plot', at: 'main .plot', go: eq('edit'), title: 'Or shape it by ear', text: 'Every point is a filter: up is louder, down is quieter.',
      task: bands ? 'Drag a point.' : 'Double-click the plot to add a point.', did: (x, was) => x.rackOut !== was.rackOut, nice: 'You can take back every change.', undo: true },
    { id: 'compare', at: filled ? 'main .card.sel .switch' : 'main .card.sel', go: eq('edit'), title: 'Before and after', text: `${filled ? 'This switch lets you' : 'Once something is loaded, a switch here lets you'} hear the sound with and without the filters. The B key does the same.`,
      ...(filled && { task: 'Switch it over.', did: (x: Engine, was: Engine) => x.bypassed.out !== was.bypassed.out, nice: 'It goes back by itself.', back: (x: Engine, was: Engine) => { if (x.bypassed.out !== was.bypassed.out) x.toggleBypass(was.bypassed.out, 'out') } }) },
    { id: 'apps', at: 'main .rows, main .empty', go: (x) => x.setView('apps'), title: 'A volume for every app', text: 'What plays appears here, and with the browser plugin every tab, too. While a Master plays, everything marked Slave gets quieter.' },
    e.listening.now === 'multichannel' && { id: 'speakers', at: 'main .around', go: (x) => x.setView('speakers'), title: 'All your loudspeakers', text: 'Click one to set its level and distance. Channel check lets you hear which one it is. The upmix makes sound for all of them from stereo.' },
    !e.phones && { id: 'routing', at: 'main .routing', go: (x) => x.setView('routing'), title: 'Where each channel goes', text: 'Pull a line from an upper dot to a lower one to connect them. Pull it away to disconnect them.' },
    !e.phones && { id: 'measure', at: 'main .tools .go', go: (x) => x.setView('measure'), title: 'Let VSC listen to your room', text: 'With a microphone, the assistant finds good places for loudspeakers and seat, and corrects what the room does.' },
    { id: 'mic', at: 'main .chain', go: (x) => x.setView('mic'), title: 'Your voice, too', text: 'EQ and plugin for your microphone. Other apps record it from the VSC sound device.' },
    { id: 'monitor', at: '[aria-label="Monitor"]', title: 'Always at hand', text: 'Both channels as one, 20 dB quieter, or silent.',
      task: 'Click Dim.', did: (x, was) => x.monitor.dim !== was.monitor.dim, nice: 'It goes back by itself.', back: (x, was) => { if (x.monitor.dim !== was.monitor.dim) x.setMonitorFlag({ dim: was.monitor.dim }) } },
    { id: 'settings', at: '.bar [aria-expanded]', title: 'Everything else', text: `Devices, the browser plugin, control from your phone. This tour is there again, under About.${inWindow && !isLinux(e.remote.platform) ? ' You can close the window: VSC goes on, and its icon in the menu bar has the volumes.' : ''}` },
  ]
  return all.filter((s): s is Step => !!s)
}

const KEY = 'vsc.tour'
export const tourSeen = () => { try { return localStorage.getItem(KEY) === 'seen' } catch { return true } }
const see = () => { try { localStorage.setItem(KEY, 'seen') } catch { /* asked again next time */ } }

export function TourOffer({ onStart }: { onStart: () => void }) {
  const [seen, setSeen] = useState(tourSeen)
  if (seen) return null
  const gone = (then?: () => void) => () => { see(); setSeen(true); then?.() }
  return (
    <div className="note hello" role="status"><b>New here?</b> A short tour shows you around. It takes a minute.
      <span className="acts"><Btn look="go" onClick={gone(onStart)}>Show me around</Btn><Btn look="plain" onClick={gone()}>No, thanks</Btn></span></div>
  )
}

const PAD = 8, GAP = 14, EDGE = 12, LEAST = 150             // around the part, to the card, to the window; so much of a tall part stays visible

export default function Tour({ e, onEnd }: { e: Engine; onEnd: () => void }) {
  const steps = stepsFor(e), [id, setId] = useState(steps[0].id), [ready, setReady] = useState(''), [done, setDone] = useState(false)
  const i = Math.max(0, steps.findIndex((s) => s.id === id)), step = steps[i], last = i === steps.length - 1
  const now = useRef(e); now.current = e
  const was = useRef(e), [before] = useState(e)
  const shade = useRef<HTMLDivElement>(null), ring = useRef<HTMLDivElement>(null), card = useRef<HTMLElement>(null), main = useRef<HTMLButtonElement>(null), first = useRef(0)

  useEffect(() => { see(); e.setShowSettings(false); e.setShowSetup(false) }, [])
  useEffect(() => {
    was.current = now.current
    step.go?.(now.current); setDone(false); setReady(id)
    main.current?.focus({ preventScroll: true })
    return () => step.back?.(now.current, was.current)
  }, [id])
  useEffect(() => { if (ready === id && !done && step.did?.(e, was.current)) setDone(true) })

  const end = (stay = false) => {
    onEnd()
    if (!stay) { e.setView(before.view); e.setPart(before.part); e.setTab(before.tab, before.part) }
    requestAnimationFrame(() => document.querySelector<HTMLElement>('nav [aria-current]')?.focus({ preventScroll: true }))
  }
  const move = (d: 1 | -1) => { const to = steps[i + d]; if (to) setId(to.id); else if (d > 0) end() }

  // Follows its part in every picture, because lists fill and the page scrolls. The sizes are taken
  // from the shade itself, so the zoom of the page does not matter.
  const at = step.at
  useLayoutEffect(() => {
    let frame = 0, seen: Element | null = null, missing = 0, last = ''
    const start = performance.now()
    const draw = () => {
      frame = requestAnimationFrame(draw)
      const box = shade.current, c = card.current, el = document.querySelector(at)
      if (!box || !c || !ring.current) return
      if (!el && missing++ < 20) return                     // the view is still loading
      const o = box.getBoundingClientRect(), z = o.width / box.offsetWidth || 1, W = o.width / z, H = o.height / z, w = c.offsetWidth, h = c.offsetHeight
      if (el && el !== seen) {                              // into view, with room for the card
        const r = el.getBoundingClientRect(), bar = document.querySelector('.bar')!, top = bar.contains(el) ? o.top : Math.max(o.top, bar.getBoundingClientRect().bottom)
        seen = el; missing = 0
        if (r.top < top || r.bottom + (PAD + GAP + h + EDGE) * z > o.bottom) el.scrollIntoView({ block: bar.contains(el) ? 'nearest' : 'start' })
      }
      const r = el?.getBoundingClientRect(), clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(Math.max(lo, hi), v))
      let x = (W - w) / 2, y = (H - h) / 2, hole = [W / 2, H / 2, W / 2, H / 2]
      if (r) {
        const l = clamp((r.left - o.left) / z - PAD, 2, W - 2), t = clamp((r.top - o.top) / z - PAD, 2, H - 2), rt = clamp((r.right - o.left) / z + PAD, l, W - 2)
        let b = clamp((r.bottom - o.top) / z + PAD, t, H - 2)
        const across = clamp((l + rt - w) / 2, EDGE, W - w - EDGE), beside = clamp((t + b - h) / 2, EDGE, H - h - EDGE)
        const below = H - h - GAP - EDGE                    // where a part may end at most, so that the card fits under it
        if (b <= below) [x, y] = [across, b + GAP]
        else if (t - GAP - h >= EDGE) [x, y] = [across, t - GAP - h]
        else if (rt + GAP + w + EDGE <= W) [x, y] = [rt + GAP, beside]
        else if (l - GAP - w >= EDGE) [x, y] = [l - GAP - w, beside]
        else { b = Math.max(Math.min(b, below), Math.min(b, t + LEAST)); [x, y] = [across, Math.min(b + GAP, H - h - EDGE)] }
        hole = [l, t, rt, b]
      }
      const [l, t, rt, b] = hole.map((v) => Math.round(v)), is = [l, t, rt, b, x, y].map(Math.round).join(' ')
      for (const n of [box, ring.current, c]) n.classList.toggle('glide', start > first.current && performance.now() - start < 350)
      if (is === last) return
      last = is
      box.style.clipPath = `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${l}px ${t}px, ${rt}px ${t}px, ${rt}px ${b}px, ${l}px ${b}px, ${l}px ${t}px)`
      Object.assign(ring.current.style, { left: `${l}px`, top: `${t}px`, width: `${rt - l}px`, height: `${b - t}px`, opacity: r ? 1 : 0 })
      Object.assign(c.style, { left: `${Math.round(x)}px`, top: `${Math.round(y)}px`, visibility: 'visible' })
    }
    first.current ||= start
    draw()
    return () => cancelAnimationFrame(frame)
  }, [at])

  useEffect(() => {
    const key = (k: KeyboardEvent) => {
      if (k.key === 'Escape' && !k.defaultPrevented && !(k.target as Element).matches?.('input:not([type=range], [type=checkbox]), select, .pop *')) end()
      const inside = card.current?.contains(k.target as Node)
      if (inside && k.key === 'ArrowRight' && !last) { k.preventDefault(); move(1) }
      if (inside && k.key === 'ArrowLeft') { k.preventDefault(); move(-1) }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  const none = !e.activePreset && e.rackOut.global.length < 2
  return (<>
    <div className="shade" ref={shade} />
    <div className="ring" ref={ring} aria-hidden="true" />
    <section className="tour" ref={card} role="dialog" aria-label="Tour" style={{ visibility: 'hidden' }}>
      <div aria-live="polite">
        <div className="line"><h2 className="grow">{step.title}</h2><span className="dim">{i + 1} of {steps.length}</span></div>
        <p>{step.text}</p>
        {step.task && <p className={`task ${done ? 'done' : ''}`}><span>{done ? step.nice : <><b>Try it:</b> {step.task}</>}</span>
          {done && step.undo && <Btn look="small" disabled={!e.canUndo} onClick={e.undo}>Undo</Btn>}</p>}
      </div>
      <div className="line">
        {!last && <Btn look="plain" onClick={() => end()}>End tour</Btn>}<span className="grow" />
        <Btn disabled={!i} onClick={() => move(-1)}>Back</Btn>
        {last && none && <Btn onClick={() => { eq('database')(e); end(true) }}>Find my {e.phones ? 'headphones' : 'loudspeakers'}</Btn>}
        <button type="button" className="btn go next" ref={main} onClick={() => move(1)}>{last ? 'Done' : 'Next'}</button>
      </div>
    </section>
  </>)
}
