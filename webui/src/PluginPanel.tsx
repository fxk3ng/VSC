import { Fragment, useEffect, useState } from 'react'
import { Card } from './Chain'
import { Btn, CopyBtn } from './ui'
import type { Engine } from './useEngine'
import type { ChainId } from './usePlugins'
import { computer, isLinux, UNDO_KEY } from './system'

// A plugin (VST3 or Audio Unit) on the way of the sound: which one, and what it does to the timing.

// Some problems end with a command for the Terminal.
function Problem({ name, text }: { name: string; text: string }) {
  const [why, command] = text.split(/: (?=xattr )/)
  return (<>
    <p><b>{name}</b>: {why}{command && ':'}</p>
    {command && <p className="command"><code>{command}</code> <CopyBtn text={command} /></p>}
  </>)
}

export function PluginCard({ e, chain, sel, onOpen }: { e: Engine; chain: ChainId; sel: boolean; onOpen: () => void }) {
  const s = e.plugins.state[chain], starting = e.plugins.starting
  return <Card title="Plugin" text={starting && sel ? `Starting ${starting}…` : s.name || 'No plugin'} mark={s.problem ? (s.loaded ? 'switched off' : 'not running') : ''} sel={sel} onOpen={onOpen}
    power={s.loaded ? { off: !s.on, onSwitch: (on) => e.plugins.setOn(chain, on) } : undefined} />
}

export default function PluginPanel({ e, chain }: { e: Engine; chain: ChainId }) {
  const { state, found, error, starting, ...act } = e.plugins, s = state[chain], mic = chain === 'recording'
  const [text, setText] = useState('')
  // Quick, because only plugins that are new or changed are looked at.
  useEffect(() => { act.clearError(); act.search(false) }, [])
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean)
  // What a maker calls "(m)" is for one channel, and the playback has two.
  const usable = found.plugins.filter((p) => mic || p.id === s.id || !/\(m\)$/i.test(p.name))
  const shown = usable.filter((p) => words.every((w) => `${p.name} ${p.maker} ${p.kind} ${p.format}`.toLowerCase().includes(w)))
  const nothing = !usable.length, layouts = found.layouts + found.plugins.length - usable.length
  const inputs = e.inputDevices.find((d) => d.uid === e.inputUid)?.inputChannels ?? 0, pairs = Array.from({ length: Math.floor(inputs / 2) }, (_, i) => 2 * i + 1)
  return (<>
    <div className="tools head">
      <h2>{s.name || 'No plugin'}</h2>{s.maker && <span className="dim">{s.maker}</span>}
      <div className="acts">
        <Btn look="plain" disabled={!s.id || !!starting} onClick={() => act.use(chain, '', '')} title="Takes the plugin out. Its settings are kept">Remove plugin</Btn>
        <Btn disabled={!s.undo || !!starting} onClick={() => act.undo(chain)} title={s.undo ? (s.undo.id ? `Bring back ${s.undo.name}, with its settings (${UNDO_KEY})` : `Take the plugin out again (${UNDO_KEY})`) : 'Nothing to undo. What you change in the window of the plugin stays'}>Undo</Btn>
        <Btn look={s.loaded ? 'go' : ''} disabled={!s.loaded || !!starting} onClick={() => act.window(chain)} title={s.loaded ? 'The controls of the plugin, in a window of its own' : 'Choose a plugin first'}>{e.remote.local === false ? `Open window on the ${computer(e.remote.platform)}` : 'Open window'}</Btn>
      </div>
    </div>
    {s.problem && <div className="note" role="status">{s.problem}{' '}
      {!s.loaded && <Btn look="small" disabled={!!starting} onClick={() => act.use(chain, s.id, s.name)}>Try again</Btn>}</div>}
    {error && <div className="note" role="alert">{error}{' '}<Btn look="small" onClick={act.clearError}>OK</Btn></div>}
    <section className="panel pad vst" aria-label="Plugin">
      <p className="hint">{!s.loaded ? (mic ? 'A plugin works on your microphone after its EQ, before other apps record it.' : 'A plugin works on the sound of all apps, before it is corrected for what you listen with. It stays when you change the output.')
        : <>{s.delay ? `Delays the sound by ${s.delayMs < 10 ? s.delayMs.toFixed(1) : Math.round(s.delayMs)} ms (${s.delay} samples), also while it is switched off.` : 'Does not delay the sound.'} Uses {s.load < 0.01 ? 'less than 1' : Math.round(s.load * 100)} % of the time available per buffer.
          {!mic && e.numChannels > 2 && ' It works on channels 1 and 2.'}{!mic && s.delayMs > 100 && ' In videos the picture will be ahead of the sound.'}</>}</p>
      {s.loaded && s.load > 0.7 && <p className="warn" role="alert">This plugin takes so long that the sound may drop out. A larger buffer helps: Settings.</p>}
      {mic && inputs > 1 && <div className="line"><label htmlFor="vst-ch">Works on</label>
        <select id="vst-ch" className="field" value={`${s.first} ${s.count}`} onChange={(x) => { const [f, n] = x.target.value.split(' ').map(Number); act.setChannels(chain, f, n) }}>
          {pairs.map((c) => <option key={c} value={`${c} 2`}>inputs {c} and {c + 1}</option>)}
          {Array.from({ length: inputs }, (_, i) => <option key={i} value={`${i + 1} 1`}>input {i + 1} only</option>)}
        </select></div>}
      <div className="search">
        {usable.length > 8 && <input className="field" style={{ width: '100%' }} placeholder="Search by name or maker" aria-label="Search your plugins" value={text} onChange={(x) => setText(x.target.value)} />}
        <ul className="list" aria-label="Your plugins">
          {nothing && <li className="item dim">{state.searching || !state.searched ? 'Looking for your plugins…' : 'No effects found.'}</li>}
          {!nothing && !shown.length && <li className="item dim">No match</li>}
          {shown.map((p, i) => { const used = p.id === s.id; return (<Fragment key={p.id}>
            {p.maker !== shown[i - 1]?.maker && <li className="group">{p.maker || 'Other makers'}</li>}
            <li><button type="button" className="item" aria-current={used || undefined} disabled={!!starting} title={used ? `${p.name} is in use` : `Use ${p.name}`} onClick={() => { if (!used) act.use(chain, p.id, p.name) }}>{p.name}</button>
              <span className="about dim">{p.kind && <span className="extra">{p.kind} · </span>}{p.format}</span>{used && s.loaded && <span className="tag use">In use</span>}</li>
          </Fragment>) })}
        </ul>
        <div className="line">
          <span className="dim grow" role="status">{starting ? `Testing and starting ${starting}…` : state.searching ? `Looking at plugin ${state.position} of ${state.total}…` : state.searched ? `${usable.length} effect${usable.length === 1 ? '' : 's'}` : ''}</span>
          <Btn look="small" disabled={state.searching} onClick={() => act.search(true)} title="Look for new plugins, and try those again that did not work">Search again</Btn>
        </div>
        {state.searched && <details className="help"><summary>What is not in the list</summary>
          {found.problems.map((p) => <Problem key={p.name} name={p.name} text={p.problem} />)}
          {found.instruments > 0 && <p>{found.instruments} instrument{found.instruments === 1 ? '' : 's'}: they make sound instead of changing it.</p>}
          {found.twice > 0 && <p>{found.twice} Audio Unit{found.twice === 1 ? '' : 's'} that you also have as VST3.</p>}
          {layouts > 0 && <p>{layouts} version{layouts === 1 ? '' : 's'} for other numbers of channels, such as mono to stereo.</p>}
          {isLinux(e.remote.platform) ? <p>Other plugins are found if they are VST3, in the folder .vst3 of your home or in /usr/lib/vst3. LV2 and VST2 plugins cannot be used.</p>
            : <p>Other plugins are found if they are VST3 or Audio Units, in the folder Library/Audio/Plug-Ins of this Mac or of your home. Older VST2 plugins (.vst) cannot be used.</p>}
        </details>}
      </div>
    </section>
  </>)
}
