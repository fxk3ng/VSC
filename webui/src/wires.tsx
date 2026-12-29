import { Btn } from './ui'

// All wires at once, in Routing: each to its own number, or everything to left and right.
export type Side = 'L' | 'R' | 'C' | null                                     // where it belongs. C: to both
type Wires = boolean[][]

// The channels of VSC, in the order in which films play: L R C LFE Ls Rs Lb Rb. Above that left
// and right take turns. LFE has no place in stereo, as in ITU-R BS.775.
export const sideOfSource = (i: number): Side => (i === 2 ? 'C' : i === 3 ? null : i % 2 ? 'R' : 'L')
export const sideOfSignal = (role: string): Side => (role === 'C' ? 'C' : role === 'Sub' ? null : /^L|l$/.test(role) ? 'L' : 'R')

const grid = (rows: number, cols: number, on: (i: number, o: number) => boolean): Wires => Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, o) => on(i, o)))
export const oneToOne = (rows: number, cols: number, place = (o: number) => o) => grid(rows, cols, (i, o) => place(o) === i)
export const toStereo = (sides: Side[], cols: number) => grid(sides.length, cols, (i, o) => (o === 0 && 'LC'.includes(sides[i] ?? '-')) || (o === Math.min(1, cols - 1) && 'RC'.includes(sides[i] ?? '-')))

// Lit while the wires are like that. few: there is not an output for each. stereo: only for more than two loudspeakers.
export default function WireButtons({ now, one, stereo, few, disabled, onPick, why }: { now: Wires; one: Wires; stereo?: Wires; few?: boolean; disabled?: boolean; onPick: (w: Wires) => void; why?: string }) {
  const same = (w: Wires) => w.every((r, i) => r.every((on, o) => on === !!now[i]?.[o]))
  const button = (text: string, title: string, w: Wires, off?: boolean) => <Btn on={!disabled && same(w)} disabled={disabled || off} title={disabled && why ? why : title} onClick={() => { if (!same(w)) onPick(w) }}>{text}</Btn>
  return <div className="group" role="group" aria-label="All wires">
    {button('1:1', few ? 'There are fewer outputs than signals' : '1 to 1, 2 to 2, 3 to 3 and so on', one, few)}
    {stereo && button('All to L/R', 'Left ones to the left, right ones to the right, the centre to both. The subwoofer channel stays out', stereo)}
  </div>
}
