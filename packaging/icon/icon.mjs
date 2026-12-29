// The app icon, drawn here and nowhere else: the curve of an EQ with a point to pull, over the
// levels of the channels. `node packaging/icon/make.mjs` makes all files from it.

// The outline that macOS gives its icons: 824 of 1024, with corners that begin gently.
const R = 185.4, A = 100, B = 924
const outline = (() => {
  const at = (cx, cy, sx, sy, flip) => (a, b) => { const [u, v] = flip ? [b, a] : [a, b]; return `${(cx + sx * u * R).toFixed(1)} ${(cy + sy * v * R).toFixed(1)}` }
  const corner = (p) => `L${p(1.528665, 0)}C${p(1.088493, 0)} ${p(0.868407, 0)} ${p(0.631494, 0.074911)}C${p(0.372824, 0.16906)} ${p(0.16906, 0.372824)} ${p(0.074911, 0.631494)}C${p(0, 0.868407)} ${p(0, 1.088493)} ${p(0, 1.528665)}`
  return `M512 ${A}${corner(at(B, A, -1, 1, false))}${corner(at(B, B, -1, -1, true))}${corner(at(A, B, 1, -1, false))}${corner(at(A, A, 1, 1, true))}Z`
})()

const BASE = 690, TOP = 344, WIDTH = 126
const y = (x) => BASE - (BASE - TOP) * Math.exp(-((x - 512) ** 2) / (2 * WIDTH * WIDTH))
const curve = Array.from({ length: 207 }, (_, i) => 100 + i * 4).map((x, i) => `${i ? 'L' : 'M'}${x} ${y(x).toFixed(1)}`).join('')
const bars = Array.from({ length: 15 }, (_, i) => 512 + (i - 7) * 52).map((x) => { const top = y(x) + 74, end = 790; return `<rect x="${x - 12}" y="${top.toFixed(1)}" width="24" height="${(end - top).toFixed(1)}" rx="12"/>` }).join('')

// small: for 64 pixels and less, with a stronger line and without the bars.
export const icon = ({ small = false } = {}) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
<defs>
<linearGradient id="back" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#404957"/><stop offset=".5" stop-color="#20252d"/><stop offset="1" stop-color="#0f1216"/></linearGradient>
<radialGradient id="light" gradientUnits="userSpaceOnUse" cx="512" cy="390" r="330"><stop offset="0" stop-color="#ff8f1f" stop-opacity=".3"/><stop offset="1" stop-color="#ff8f1f" stop-opacity="0"/></radialGradient>
<linearGradient id="line" gradientUnits="userSpaceOnUse" x1="100" y1="0" x2="924" y2="0"><stop offset="0" stop-color="#ff5626"/><stop offset=".5" stop-color="#ffb638"/><stop offset="1" stop-color="#ff5626"/></linearGradient>
<linearGradient id="bars" gradientUnits="userSpaceOnUse" x1="0" y1="400" x2="0" y2="790"><stop offset="0" stop-color="#ffb638" stop-opacity=".95"/><stop offset=".55" stop-color="#ff6d22" stop-opacity=".55"/><stop offset="1" stop-color="#ff5626" stop-opacity="0"/></linearGradient>
<linearGradient id="knob" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#cfd5dc"/></linearGradient>
<linearGradient id="edge" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".5"/><stop offset=".22" stop-color="#fff" stop-opacity=".1"/><stop offset="1" stop-color="#fff" stop-opacity=".05"/></linearGradient>
<filter id="shadow" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="12" stdDeviation="13" flood-opacity=".32"/></filter>
<filter id="glow" filterUnits="userSpaceOnUse" x="0" y="200" width="1024" height="660"><feGaussianBlur stdDeviation="24"/></filter>
<filter id="lift" x="-50%" y="-50%" width="200%" height="220%"><feDropShadow dx="0" dy="10" stdDeviation="11" flood-opacity=".6"/></filter>
<clipPath id="in"><path d="${outline}"/></clipPath>
</defs>
<path d="${outline}" fill="#15181c"${small ? '' : ' filter="url(#shadow)"'}/>
<g clip-path="url(#in)">
<rect width="1024" height="1024" fill="url(#back)"/><rect width="1024" height="1024" fill="url(#light)"/>
${small ? '' : `<g fill="url(#bars)">${bars}</g>
<path d="${curve}" fill="none" stroke="#ff7a1e" stroke-width="44" opacity=".55" filter="url(#glow)"/>`}
<path d="${curve}" fill="none" stroke="url(#line)" stroke-width="${small ? 74 : 46}"/>
<path d="${outline}" fill="none" stroke="url(#edge)" stroke-width="8"/>
</g>
<circle cx="512" cy="${TOP}" r="${small ? 84 : 60}" fill="url(#knob)"${small ? '' : ' filter="url(#lift)"'}/><circle cx="512" cy="${TOP}" r="${small ? 36 : 25}" fill="#ff7a1e"/>
</svg>
`
