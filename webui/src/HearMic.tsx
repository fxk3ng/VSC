import { Btn, Check } from './ui'
import type { Engine } from './useEngine'

// Listening to the microphone. Off unless chosen here, because through speakers it
// howls. The engine enforces it and ends it when a device changes.
export default function HearMic({ e }: { e: Engine }) {
  return (<>
    <Check on={e.mic.on} onChange={e.setMicMonitor} title="Turns itself off when you change the output or the microphone, and when VSC quits">Hear the microphone in the output</Check>
    {e.mic.on && <span className="warn" role="status">Use headphones: through speakers this can howl.
      {!e.feedback.enabled && <> Howling protection is off. <Btn look="small" onClick={() => e.setFeedbackProtect(true)}>Turn it on</Btn></>}</span>}
  </>)
}
