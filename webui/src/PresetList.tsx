import { useState } from 'react'
import { baseOf, CHANGED, TAIL } from './library'
import { Btn, Check, ConfirmBtn, Popup } from './ui'
import type { Engine } from './useEngine'

export default function PresetList({ e }: { e: Engine }) {
  const used = baseOf(e.activePreset), changed = e.activePreset.endsWith(CHANGED)
  return (<div className="search">
    <ul className="list" aria-label="Your presets">
      {e.presets.length === 0 && <li className="item dim">None yet. Make the sound you want, then click “Save as preset”.</li>}
      {e.presets.map((p) => (
        <li key={p}>
          <button type="button" className="item" aria-current={p === used || undefined} title={p === used && !changed ? `${p} is in use` : `Load ${p}`} onClick={() => { e.loadPreset(p) }}>{p}</button>
          {p === used && <span className="tag use">{changed ? 'In use, changed' : 'In use'}</span>}
          <ConfirmBtn look="small plain" label={`Delete preset ${p}`} onConfirm={() => e.deletePreset(p)}>Delete</ConfirmBtn>
        </li>
      ))}
    </ul>
    {e.presetError && <p className="warn" role="alert">{e.presetError}</p>}
    <Check on={e.presetAll} onChange={e.setPresetAll} title="Undo brings back the EQ, not the routing">Also load the routing and the microphone EQ saved with it</Check>
  </div>)
}

// Says what will happen: a new one, or which one is replaced.
export function SavePreset({ e }: { e: Engine }) {
  const own = baseOf(e.activePreset), known = e.presets.includes(own)
  const [name, setName] = useState<string | null>(null), [saved, setSaved] = useState('')
  const [failed, setFailed] = useState(false)
  const text = name ?? (known ? own : TAIL.test(own) ? own.replace(TAIL, '').replace(',', '') : own.split(' · ')[0])
  const old = e.presets.find((p) => p.toLowerCase() === text.trim().toLowerCase())
  const save = async (close: () => void) => {
    const got = await e.savePreset(old ?? text)
    setFailed(!got); if (!got) return
    setName(null); setSaved(got); window.setTimeout(() => setSaved(''), 2500); close()
  }
  const nothing = !e.rackOut.global.length && !e.rackOut.channels.some((c) => c.length)
  return (<>
    <Popup name="Save as preset" className="save" label={saved ? 'Saved' : 'Save as preset'} disabled={nothing} title={nothing ? 'There is nothing to save yet' : 'Keep these filters under a name'}>
      {(close) => (<>
        <h2>Save as preset</h2>
        <div className="row">
          <input className="field grow" autoFocus onFocus={(x) => x.target.select()} placeholder="Name" aria-label="Preset name" maxLength={80} value={text}
            onChange={(x) => setName(x.target.value)} onKeyDown={(x) => { if (x.key === 'Enter') save(close) }} />
          <Btn look="go" onClick={() => save(close)} disabled={!text.trim()}>{old ? 'Replace' : 'Save'}</Btn>
        </div>
        {failed && <p className="warn" role="alert">That did not work. Is the VSC engine running?</p>}
        <p className="hint">{old ? `“${old}” exists and will be replaced.` : 'You find it under “Your presets”.'} The routing and the microphone EQ are saved with it, the room correction is not.</p>
      </>)}
    </Popup>
    <span className="sr" role="status">{saved && `Saved as ${saved}`}</span>
  </>)
}
