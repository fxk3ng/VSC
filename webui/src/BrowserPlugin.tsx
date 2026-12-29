import { useState } from 'react'
import { NO_ANSWER, post } from './api'
import { Btn } from './ui'
import { keep, usePoll } from './usePoll'
import type { Engine } from './useEngine'
import { computer, files, isLinux } from './system'

// stays: the browser keeps it after a restart
export type Plugin = { browser: string; name: string; connected: boolean; current: boolean; stays: boolean }

// Installing the browser plugin. No browser lets an app do the last step, so the
// button opens what is needed and this says what to do there. The line turns green
// by itself once the plugin reports to the engine.
export default function BrowserPlugin({ e, only }: { e: Engine; only?: string[] }) {
  const [list, setList] = useState<Plugin[]>([])
  const [open, setOpen] = useState('')
  const [error, setError] = useState('')
  usePoll<{ browsers?: Plugin[] }>('/api/browser/plugin', 2000, true, (d) => setList(keep(d.browsers ?? [])))
  const onMac = e.remote.local !== false
  const install = (browser: string) => {
    setOpen(browser); setError('')
    post('/api/browser/plugin/install', { browser }).then((d) => setError(d.error ?? ''), () => setError(NO_ANSWER))
  }
  const shown = list.filter((b) => !only || only.includes(b.browser))
  if (!shown.length) return only ? null : <p className="dim">No browser found that the plugin works with.{isLinux(e.remote.platform) ? '' : ' Safari is not supported.'}</p>
  return (<>
    {shown.map((b) => (
      <div key={b.browser} className="plugin">
        <div className="line">
          <span className="browser">{b.name}</span>
          {b.connected && b.current ? <span className="fine" role="status">✓ Installed and connected</span> : onMac
            ? <Btn look="small" onClick={() => install(b.browser)}>{b.connected ? `Update the plugin in ${b.name}` : `Install the plugin in ${b.name}`}</Btn>
            : <span className="dim">Install it on the {computer(e.remote.platform)} itself</span>}
        </div>
        {open === b.browser && !(b.connected && b.current) && (error ? <p className="warn" role="alert">{error}</p> : b.browser !== 'firefox' ? (
          <ol className="steps">
            <li>On the page that just opened in {b.name}, switch on <b>Developer mode</b> at the top right and leave it on. {b.name} turns the plugin off without it.</li>
            {b.connected && <li>There, remove the old <b>VSC Tab Control</b>.</li>}
            <li>Drag the folder <b>VSC Tab Control</b> from the window of {files(e.remote.platform)} onto the page.</li>
            <li>Done. It stays installed, and VSC keeps its files up to date.</li>
          </ol>
        ) : b.stays ? (
          <ol className="steps"><li>Firefox asks whether to add <b>VSC Tab Control</b>. Click <b>Add</b>. It stays installed.</li></ol>
        ) : (<>
          <p className="warn">Firefox only keeps add-ons that Mozilla has signed, and this version of VSC has no signed one. It works until you quit Firefox:</p>
          <ol className="steps">
            <li>In Firefox, open <code>about:debugging#/runtime/this-firefox</code></li>
            <li>Click <b>Load Temporary Add-on</b> and choose <b>manifest.json</b> in the folder that just opened in {files(e.remote.platform)}.</li>
          </ol>
        </>))}
      </div>
    ))}
  </>)
}
