import type { LookLut } from '../engine/types'
import { LOOK_LOG } from '../engine/types'
import type { HslChannel } from '../types/edits'
import type { Tone, Vec3 } from './color'
import { compressGamut, filmic, fromOklab, LMS_TO_REC2020, LAB_TO_LMS, REC2020_TO_LMS, smoothstep, srgbDecode, srgbEncode } from './color'

/** [Oklab hue in degrees, strength]; strength 1 = barely there, 3 = obvious */
export type Tint = [hue: number, strength: number]
/** hue shift in degrees, saturation and lightness as fractions (0.2 = +20 %) */
export interface Band { h?: number; s?: number; l?: number }

/** A look is only these numbers. Everything is optional except the tone curve. */
export interface LookDef {
  tone: Partial<Tone>
  /** overall saturation multiplier */ sat?: number
  /** saturation multipliers in shadows, midtones, highlights */ satTone?: Vec3
  /** 0..1: rein in already-strong colours more than weak ones */ rolloff?: number
  /** 0..1: how much of the scene hue survives bright, saturated light (1 = exact, 0 = film-like drift to yellow/cyan) */ hueKeep?: number
  bands?: Partial<Record<HslChannel, Band>>
  shadows?: Tint; midtones?: Tint; highlights?: Tint
  /** per-layer curve differences (crossover): EV speed and contrast multiplier for R, G, B */
  layers?: { ev?: Vec3; contrast?: Vec3 }
  /** black & white: weights of linear R, G, B, normalised here. Like a filter in front of the lens */ mono?: Vec3
}

export const TONE: Tone = { mid: 0.461, contrast: 0.187, toe: 2.8, shoulder: 4.8, black: 0.004, white: 1.005 }
/** Oklab hue centres of the mixer bands */
export const BAND_HUES: Record<HslChannel, number> = { red: 25, orange: 55, yellow: 100, green: 142, aqua: 195, blue: 255, purple: 300, magenta: 345 }
const ORDER: HslChannel[] = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta']

/** One value per hue degree, cosine-interpolated between band centres. */
function bandTable(def: LookDef, key: keyof Band): Float64Array | null {
  const val = ORDER.map((c) => def.bands?.[c]?.[key] ?? 0)
  if (!val.some(Boolean)) return null
  const t = new Float64Array(362)
  for (let d = 0; d < 362; d++) {
    const h = d % 360
    let i = ORDER.length - 1
    for (let k = 0; k < ORDER.length; k++) if (h >= BAND_HUES[ORDER[k]]) i = k
    if (h < BAND_HUES.red) i = ORDER.length - 1
    const j = (i + 1) % ORDER.length
    const a = BAND_HUES[ORDER[i]], span = (BAND_HUES[ORDER[j]] - a + 360) % 360, x = ((h - a + 360) % 360) / span
    const w = 0.5 - 0.5 * Math.cos(Math.PI * x)
    t[d] = val[i] * (1 - w) + val[j] * w
  }
  return t
}
const at = (t: Float64Array | null, h: number): number => { if (!t) return 0; const i = h | 0; return t[i] + (t[i + 1] - t[i]) * (h - i) }

/** Lookup tables stand in for pow() in the inner loop: about 3x faster, error below 1e-4 */
const ENC_N = 4096
const ENC = Float64Array.from({ length: ENC_N + 2 }, (_, i) => srgbEncode((i / ENC_N) ** 2))
const encode = (x: number): number => { const t = Math.sqrt(x) * ENC_N, i = t | 0; return ENC[i] + (ENC[i + 1] - ENC[i]) * (t - i) }
const EV_LO = LOOK_LOG.minEv - 2, EV_STEPS = 64
/** scene EV -> linear display light, for one film layer */
function curveTable(t: Tone, evShift: number): (x: number) => number {
  const n = (LOOK_LOG.maxEv + 2 - EV_LO) * EV_STEPS
  const tab = Float64Array.from({ length: n + 2 }, (_, i) => srgbDecode(filmic(EV_LO + i / EV_STEPS + evShift, t)))
  return (x) => {
    const p = Math.min(n, Math.max(0, (Math.log2(x > 1e-9 ? x / LOOK_LOG.grey : 1e-9) - EV_LO) * EV_STEPS)), i = p | 0
    return tab[i] + (tab[i + 1] - tab[i]) * (p - i)
  }
}

/** share of grey mixed in ahead of the curve: keeps single-colour lights (LEDs, neon) from slamming one channel */
const INSET = 0.04
const DEG = Math.PI / 180

/** Returns f(linear Rec.2020) -> display-encoded Rec.2020 written into out. Split from the lattice loop so tests can check it exactly. */
export function compileLook(def: LookDef): (r: number, g: number, b: number, out: Vec3) => void {
  const tone: Tone = { ...TONE, ...def.tone }
  const ev = def.layers?.ev ?? [0, 0, 0], ct = def.layers?.contrast ?? [1, 1, 1]
  const [fr, fg, fb] = [0, 1, 2].map((i) => curveTable({ ...tone, contrast: tone.contrast * ct[i] }, ev[i]))
  const tint = (t: Tint | undefined): [number, number] => (t ? [Math.cos(t[0] * DEG) * t[1] * 0.01, Math.sin(t[0] * DEG) * t[1] * 0.01] : [0, 0])
  const [sa, sb] = tint(def.shadows), [ma, mb] = tint(def.midtones), [ha, hb] = tint(def.highlights)
  const tinted = !!(def.shadows || def.midtones || def.highlights)
  const split = (L: number, i: 0 | 1): number => {
    const s = (1 - smoothstep(0.15, 0.75, L)) * smoothstep(0, 0.22, L), h = smoothstep(0.45, 0.95, L) * (1 - 0.55 * smoothstep(0.93, 1, L)), m = 4 * L * (1 - L)
    return i ? s * sb + m * mb + h * hb : s * sa + m * ma + h * ha
  }

  if (def.mono) {
    const sum = def.mono[0] + def.mono[1] + def.mono[2], [wr, wg, wb] = def.mono.map((x) => x / sum)
    return (r, g, b, out) => {
      const v = fg(wr * r + wg * g + wb * b)
      if (!tinted) { out[0] = out[1] = out[2] = encode(v); return }
      const L = Math.cbrt(v)
      const q = compressGamut(fromOklab(L, split(L, 0), split(L, 1)))
      out[0] = encode(q[0]); out[1] = encode(q[1]); out[2] = encode(q[2])
    }
  }

  const sat = def.sat ?? 1, [s0, s1, s2] = def.satTone ?? [1, 1, 1], roll = def.rolloff ?? 0.15
  // with crossed layers a grey is tinted on purpose, so its (meaningless) scene hue must not steer the result
  const keep = def.layers ? 0 : def.hueKeep ?? 0.75
  const bh = bandTable(def, 'h'), bs = bandTable(def, 's'), bl = bandTable(def, 'l')
  const m = REC2020_TO_LMS, k = LAB_TO_LMS, w = LMS_TO_REC2020, q: Vec3 = [0, 0, 0]
  return (r, g, b, out) => {
    const y = (0.2627 * r + 0.678 * g + 0.0593 * b) * INSET
    r = r * (1 - INSET) + y; g = g * (1 - INSET) + y; b = b * (1 - INSET) + y
    // scene hue
    let l = Math.cbrt(m[0] * r + m[1] * g + m[2] * b), n = Math.cbrt(m[3] * r + m[4] * g + m[5] * b), s = Math.cbrt(m[6] * r + m[7] * g + m[8] * b)
    let a0 = 1.9779984951 * l - 2.428592205 * n + 0.4505937099 * s, b0 = 0.0259040371 * l + 0.7827717662 * n - 0.808675766 * s
    // film curve per layer
    const R = fr(r), G = fg(g), B = fb(b)
    l = Math.cbrt(m[0] * R + m[1] * G + m[2] * B); n = Math.cbrt(m[3] * R + m[4] * G + m[5] * B); s = Math.cbrt(m[6] * R + m[7] * G + m[8] * B)
    let L = 0.2104542553 * l + 0.793617785 * n - 0.0040720468 * s
    let A = 1.9779984951 * l - 2.428592205 * n + 0.4505937099 * s, Bb = 0.0259040371 * l + 0.7827717662 * n - 0.808675766 * s
    let C = Math.sqrt(A * A + Bb * Bb)
    const c = C
    if (C > 1e-7) {
      // steer the direction back toward the scene hue, keep the curve's chroma
      const c0 = Math.sqrt(a0 * a0 + b0 * b0)
      if (c0 > 1e-7) {
        a0 = A / C * (1 - keep) + a0 / c0 * keep; b0 = Bb / C * (1 - keep) + b0 / c0 * keep
        const d = Math.sqrt(a0 * a0 + b0 * b0)
        if (d > 1e-3) { A = a0 / d * C; Bb = b0 / d * C }
      }
      let h = Math.atan2(Bb, A) / DEG
      if (h < 0) h += 360
      const cw = smoothstep(0, 0.09, C)
      const st = L < 0.5 ? s0 + (s1 - s0) * smoothstep(0.1, 0.5, L) : s1 + (s2 - s1) * smoothstep(0.5, 0.95, L)
      C *= sat * st * (1 + at(bs, h))
      C = C / (1 + roll * (C / 0.22) ** 2)
      L *= 1 + at(bl, h) * cw * (1 - smoothstep(0.85, 1, L))
      if (bh) { h += at(bh, h) * cw; A = Math.cos(h * DEG) * C; Bb = Math.sin(h * DEG) * C } else { A *= C / c; Bb *= C / c }
    }
    if (tinted) { A += split(L, 0); Bb += split(L, 1) }
    l = (k[0] * L + k[1] * A + k[2] * Bb) ** 3; n = (k[3] * L + k[4] * A + k[5] * Bb) ** 3; s = (k[6] * L + k[7] * A + k[8] * Bb) ** 3
    q[0] = w[0] * l + w[1] * n + w[2] * s; q[1] = w[3] * l + w[4] * n + w[5] * s; q[2] = w[6] * l + w[7] * n + w[8] * s
    compressGamut(q)
    out[0] = encode(q[0]); out[1] = encode(q[1]); out[2] = encode(q[2])
  }
}

export const LOOK_SIZE = 33
/** linear value at each lattice step; the first step stands in for black */
export function latticeAxis(size = LOOK_SIZE): Float64Array {
  return Float64Array.from({ length: size }, (_, i) => LOOK_LOG.grey * 2 ** (LOOK_LOG.minEv + (i / (size - 1)) * (LOOK_LOG.maxEv - LOOK_LOG.minEv)))
}
export function buildLut(def: LookDef, size = LOOK_SIZE): LookLut {
  const f = compileLook(def), ax = latticeAxis(size), data = new Float32Array(size ** 3 * 3), out: Vec3 = [0, 0, 0]
  let o = 0
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    f(ax[r], ax[g], ax[b], out)
    data[o++] = out[0]; data[o++] = out[1]; data[o++] = out[2]
  }
  return { size, data, mono: !!def.mono }
}
