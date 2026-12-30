import type { Audio, InputDevice } from './useDevices'

// The microphone and the format, as fields to choose from: in Settings, in the microphone view and in the panel of the menu bar.
export const kHz = (r: number) => `${r % 1000 === 0 ? r / 1000 : (r / 1000).toFixed(1)} kHz`
export const msOf = (a: Audio) => (a.sampleRate ? (a.bufferSize / a.sampleRate * 1000).toFixed(1) : '—')

export const MicField = (p: { inputUid: string; inputDevices: InputDevice[]; inputSwitching: boolean; selectInput: (uid: string) => void }) => (
  <select className="field mic" aria-label="Microphone" value={p.inputUid} disabled={p.inputSwitching} onChange={(x) => p.selectInput(x.target.value)}
    title="This input goes through the microphone EQ into VSC, for recording">
    <option value="">Off</option>
    {p.inputDevices.map((d) => <option key={d.uid} value={d.uid}>{d.name}, {d.inputChannels} channel{d.inputChannels > 1 ? 's' : ''}</option>)}
  </select>
)

export const FormatFields = ({ audio, busy, apply }: { audio: Audio; busy: boolean; apply: (patch: Partial<Pick<Audio, 'sampleRate' | 'bufferSize'>>) => void }) => (<>
  <select className="field" aria-label="Sample rate" value={audio.sampleRate} disabled={busy || !audio.sampleRates.length} onChange={(x) => apply({ sampleRate: +x.target.value })}>
    {!audio.sampleRates.length && <option value={audio.sampleRate}>{audio.sampleRate ? kHz(audio.sampleRate) : '—'}</option>}
    {audio.sampleRates.map((r) => <option key={r} value={r}>{kHz(r)}</option>)}
  </select>
  <select className="field" aria-label="Buffer size" value={audio.bufferSize} disabled={busy || !audio.bufferSizes.length} onChange={(x) => apply({ bufferSize: +x.target.value })}>
    {!audio.bufferSizes.length && <option value={audio.bufferSize}>{audio.bufferSize || '—'}</option>}
    {audio.bufferSizes.map((b) => <option key={b} value={b}>{b} samples</option>)}
  </select>
</>)
