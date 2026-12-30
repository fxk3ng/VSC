import { useLayoutEffect, useState } from 'react'
import { PHONE, TOUCH } from './phone'
import { Btn } from './ui'

// The size of the whole interface. Each browser and the app window remember their
// own. CSS `zoom` lays the page out again, so nothing gets blurred or cut off, but
// it leaves viewport units and media queries alone: ui.css divides the first by
// --zoom and uses data-narrow and data-wide in place of the second.
const STEPS = [50, 60, 70, 80, 90, 100, 110, 125, 150, 175, 200]
const KEY = 'vsc.zoom'
const stored = () => { try { const v = Number(localStorage.getItem(KEY)); return STEPS.includes(v) ? v : 100 } catch { return 100 } }

let percent = stored()
const root = document.documentElement
const layout = () => {
  const w = window.innerWidth / (percent / 100)
  root.toggleAttribute('data-narrow', w <= 900); root.toggleAttribute('data-wide', w >= 1460)
  root.toggleAttribute('data-phone', TOUCH && w <= PHONE)
}
const apply = () => {
  root.style.setProperty('zoom', String(percent / 100))
  root.style.setProperty('--zoom', String(percent / 100))
  layout()
}
apply()   // before the first picture, so that nothing jumps
window.addEventListener('resize', layout)

export default function Zoom() {
  const [value, setValue] = useState(percent)
  useLayoutEffect(() => {
    if (value === percent) return
    percent = value
    apply()
    window.dispatchEvent(new Event('resize'))
    try { localStorage.setItem(KEY, String(value)) } catch { /* 100 % again next time */ }
  }, [value])
  const step = (d: 1 | -1) => setValue((v) => STEPS[STEPS.indexOf(v) + d] ?? v)
  return (
    <div className="group zoom" role="group" aria-label="Size of the view">
      <Btn look="icon" aria-label="Smaller" title="Make everything smaller" disabled={value === STEPS[0]} onClick={() => step(-1)}>−</Btn>
      <Btn look="plain" aria-label={`Size ${value} %, set to 100 %`} title="Back to 100 %" onClick={() => setValue(100)}>{value} %</Btn>
      <Btn look="icon" aria-label="Larger" title="Make everything larger" disabled={value === STEPS[STEPS.length - 1]} onClick={() => step(1)}>+</Btn>
    </div>
  )
}
