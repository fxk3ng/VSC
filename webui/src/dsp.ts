// Biquad DSP mirrored from engine/Source/Biquad.h so the drawn response matches
// what the engine renders audibly. Filter types are integer-coded to match the C++.

export type FilterType =
  | 'peaking' | 'lowshelf' | 'highshelf' | 'lowpass' | 'highpass' | 'notch'

export const TYPE_ORDER: FilterType[] = [
  'peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch',
]
export const typeToInt = (t: FilterType) => TYPE_ORDER.indexOf(t)
export const intToType = (i: number): FilterType => TYPE_ORDER[i] ?? 'peaking'

// Types whose vertical handle position maps to gain (others are gain-less).
export const HAS_GAIN: Record<FilterType, boolean> = {
  peaking: true, lowshelf: true, highshelf: true,
  lowpass: false, highpass: false, notch: false,
}

export const TYPE_LABEL: Record<FilterType, string> = {
  peaking: 'Peak', lowshelf: 'Low shelf', highshelf: 'High shelf',
  lowpass: 'Low pass', highpass: 'High pass', notch: 'Notch',
}

// LFO shapes for frequency modulation — integer-coded to match Biquad.h.
export type LfoShape = 'sine' | 'triangle'
export const LFO_SHAPE_ORDER: LfoShape[] = ['sine', 'triangle']
export const lfoShapeToInt = (s: LfoShape) => LFO_SHAPE_ORDER.indexOf(s)
export const intToLfoShape = (i: number): LfoShape => LFO_SHAPE_ORDER[i] ?? 'sine'
export const LFO_SHAPE_LABEL: Record<LfoShape, string> = {
  sine: 'Sine', triangle: 'Tri',
}

export type Band = {
  id: number
  type: FilterType
  frequency: number
  gainDb: number
  q: number
  enabled: boolean
  lfoOn: boolean
  lfoRateHz: number
  lfoDepth: number       // octaves
  lfoShape: LfoShape
}

export type Coeffs = { b0: number; b1: number; b2: number; a1: number; a2: number }

export function computeCoeffs(
  type: FilterType, freqHz: number, gainDb: number, q: number, fs: number,
): Coeffs {
  const f = Math.min(Math.max(freqHz, 1), fs * 0.49)
  const qq = Math.max(q, 0.0001)
  const A = Math.pow(10, gainDb / 40)
  const w0 = (2 * Math.PI * f) / fs
  const cw = Math.cos(w0)
  const sw = Math.sin(w0)
  const alpha = sw / (2 * qq)
  const sqA = Math.sqrt(A)

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0
  switch (type) {
    case 'peaking':
      b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A
      a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break
    case 'lowshelf':
      b0 = A * ((A + 1) - (A - 1) * cw + 2 * sqA * alpha)
      b1 = 2 * A * ((A - 1) - (A + 1) * cw)
      b2 = A * ((A + 1) - (A - 1) * cw - 2 * sqA * alpha)
      a0 = (A + 1) + (A - 1) * cw + 2 * sqA * alpha
      a1 = -2 * ((A - 1) + (A + 1) * cw)
      a2 = (A + 1) + (A - 1) * cw - 2 * sqA * alpha; break
    case 'highshelf':
      b0 = A * ((A + 1) + (A - 1) * cw + 2 * sqA * alpha)
      b1 = -2 * A * ((A - 1) + (A + 1) * cw)
      b2 = A * ((A + 1) + (A - 1) * cw - 2 * sqA * alpha)
      a0 = (A + 1) - (A - 1) * cw + 2 * sqA * alpha
      a1 = 2 * ((A - 1) - (A + 1) * cw)
      a2 = (A + 1) - (A - 1) * cw - 2 * sqA * alpha; break
    case 'lowpass':
      b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break
    case 'highpass':
      b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break
    case 'notch':
      b0 = 1; b1 = -2 * cw; b2 = 1
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
}

// Magnitude response of one biquad at frequency f (in dB).
export function magnitudeDb(c: Coeffs, f: number, fs: number): number {
  const w = (2 * Math.PI * f) / fs
  const cw = Math.cos(w), c2 = Math.cos(2 * w)
  const sw = Math.sin(w), s2 = Math.sin(2 * w)
  const numRe = c.b0 + c.b1 * cw + c.b2 * c2
  const numIm = -(c.b1 * sw + c.b2 * s2)
  const denRe = 1 + c.a1 * cw + c.a2 * c2
  const denIm = -(c.a1 * sw + c.a2 * s2)
  const num = numRe * numRe + numIm * numIm
  const den = denRe * denRe + denIm * denIm
  return 10 * Math.log10(num / Math.max(den, 1e-20))
}

// Response of all enabled bands together (cascaded, so dB add up).
export function responseDb(bands: Band[], freqs: number[], fs: number): number[] {
  const cs = bands.filter((b) => b.enabled).map((b) => computeCoeffs(b.type, b.frequency, b.gainDb, b.q, fs))
  return freqs.map((f) => cs.reduce((sum, c) => sum + magnitudeDb(c, f, fs), 0))
}
