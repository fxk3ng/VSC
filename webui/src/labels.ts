// What plays is known by its name: "<measurement>, <curve or room> · measured (3 positions)".
// While comparing without a correction it is one of these. A change by hand is noted at the end.
export const NONE = 'No correction', NO_ROOM = 'No room correction', CHANGED = ' · changed'
export const baseOf = (label: string) => (label.endsWith(CHANGED) ? label.slice(0, -CHANGED.length) : label)
export const TAIL = / · measured \(\d+ positions?\)$/
