import type React from 'react'
import type { Engine, Listening } from './useEngine'

const svg = (body: React.ReactNode) => <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8">{body}</svg>
const box = <><rect x="4.5" y="1.9" width="11" height="16.2" rx="1.6" /><circle cx="10" cy="6" r="1.4" fill="currentColor" /><circle cx="10" cy="12.6" r="2.9" /></>
const small = (x: number, y: number) => <rect x={x} y={y} width="4" height="5.4" rx="1" fill="currentColor" stroke="none" />
// The last one: how it is called within a sentence.
export const LISTEN: [Listening, string, React.ReactNode, string][] = [
  ['headphones', 'Headphones', svg(<><path d="M3 12v-1.5a7 7 0 0 1 14 0V12" /><rect x="2" y="11.5" width="4" height="6" rx="1.4" fill="currentColor" /><rect x="14" y="11.5" width="4" height="6" rx="1.4" fill="currentColor" /></>), 'headphones'],
  ['loudspeakers', '2.0 / 2.1', svg(box), 'stereo loudspeakers'],
  ['multichannel', 'Multichannel', svg(<>{small(1.4, 3)}{small(8, 1.4)}{small(14.6, 3)}{small(2.6, 12.6)}{small(13.4, 12.6)}<circle cx="10" cy="11.6" r="1.7" /></>), 'multichannel loudspeakers'],
]

// Where the headphones or the loudspeakers play: the device, and which of its
// channels. With `recall` another device brings back its own EQ; otherwise the
// EQ goes along. `brief` leaves the channels out if there is nothing to choose. More
// than two loudspeakers use all channels, each as set in the view Loudspeakers.
export default function OutputOf({ e, mode, recall, brief }: { e: Pick<Engine, 'listening' | 'output' | 'devices' | 'switching'> & { listen: (mode: Listening, to: { device?: string; channel?: number; recall?: boolean }) => unknown }; mode: Listening; recall?: boolean; brief?: boolean }) {
  const what = LISTEN.find(([m]) => m === mode)![3], k = e.listening[mode], channel = k.channel ?? 0
  const uid = k.device || (e.listening.now === mode ? e.output : '')
  const d = e.devices.find((x) => x.uid === uid), count = d?.channels ?? 0
  const firsts = count > 2 ? Array.from({ length: Math.floor(count / 2) }, (_, i) => 2 * i + 1) : []
  if (channel && !firsts.includes(channel)) firsts.push(channel)
  const text = (c: number) => {
    const names = [c, c + 1].map((n) => d?.channelNames?.[n - 1] ?? '').filter((n) => n && !/^\d+$/.test(n)).join(', ')
    return `Channels ${c}/${c + 1}${c + 1 > count ? ' (not available)' : names && `: ${names}`}`
  }
  return (<>
    <select className="field grow device" aria-label={`Output of your ${what}`} value={uid} disabled={e.switching || !e.devices.length} onChange={(x) => e.listen(mode, { device: x.target.value, recall })}>
      {!d && <option value={uid}>{uid ? `${k.deviceName || 'Earlier output'} (not connected)` : 'The output in use'}</option>}
      {e.devices.map((x) => <option key={x.uid} value={x.uid}>{x.name}{x.isAggregate ? ' (aggregate)' : ''}</option>)}
    </select>
    {d && mode !== 'multichannel' && (!brief || firsts.length > 0) && <select className="field channels" aria-label={`Channels of your ${what}`} value={channel} disabled={e.switching || !firsts.length}
      title="Left plays on the first, right on the second. All: as connected in Routing" onChange={(x) => e.listen(mode, { device: uid, channel: +x.target.value })}>
      <option value={0}>{count > 8 ? 'First 8, as in Routing' : count > 2 ? `All ${count}, as in Routing` : count === 2 ? 'Channels 1/2' : 'Channel 1'}</option>
      {firsts.map((c) => <option key={c} value={c}>{text(c)}</option>)}
    </select>}
  </>)
}
