import type { Tone, V3 } from '../engine/math'
import { bandWeights, filmic, fromOklab, luma, smoothstep, srgbDecode, srgbEncode, toOklab } from '../engine/math'
import type { LookLut } from '../engine/types'
import { LOOK_LOG, lookDecode } from '../engine/types'
import type { HslChannel } from '../types/edits'
import { HSL_CHANNELS } from '../types/edits'
import { compressGamut } from './color'

/** [Oklab hue in degrees, strength]; strength 1 = barely there, 3 = obvious */
export type Tint = [hue: number, strength: number]
/** hue shift in degrees, saturation and lightness as fractions (0.2 = +20 %) */
interface Band { h?: number; s?: number; l?: number }

/** A look is only these numbers. Everything is optional except the tone curve. */
export interface LookDef {
  tone: Partial<Tone>
  /** overall saturation multiplier */ sat?: number
  /** saturation multipliers in shadows, midtones, highlights */ satTone?: V3
  /** 0..1: rein in already-strong colours more than weak ones */ rolloff?: number
  /** 0..1: how much of the scene hue survives bright, saturated light (1 = exact, 0 = film-like drift to yellow/cyan) */ hueKeep?: number
  bands?: Partial<Record<HslChannel, Band>>
  shadows?: Tint; midtones?: Tint; highlights?: Tint
  /** per-layer curve differences (crossover): EV speed and contrast multiplier for R, G, B */
  layers?: { ev?: V3; contrast?: V3 }
  /** black & white: weights of linear R, G, B, normalised here. Like a filter in front of the lens */ mono?: V3
}

const TONE: Tone = { mid: 0.461, contrast: 0.187, toe: 2.8, shoulder: 4.8, black: 0.004, white: 1.005 }

/** One value per hue degree, blended between the mixer bands. */
function bandTable(def: LookDef, key: keyof Band): Float64Array | null {
  const val = HSL_CHANNELS.map((c) => def.bands?.[c]?.[key] ?? 0)
  return val.some(Boolean) ? Float64Array.from({ length: 362 }, (_, d) => bandWeights(d).reduce((sum, w, i) => sum + w * val[i], 0)) : null
}
const at = (t: Float64Array | null, h: number): number => { if (!t) return 0; const i = h | 0; return t[i] + (t[i + 1] - t[i]) * (h - i) }

/** Lookup tables stand in for pow() in the inner loop: about 3x faster, error below 1e-4 */
const ENC_N = 4096
const ENC = Float64Array.from({ length: ENC_N + 2 }, (_, i) => srgbEncode((i / ENC_N) ** 2))
const encode = (x: number): number => { const t = Math.sqrt(x) * ENC_N, i = t | 0; return ENC[i] + (ENC[i + 1] - ENC[i]) * (t - i) }
const write = (v: V3, out: V3): void => { for (let i = 0; i < 3; i++) out[i] = encode(v[i]) }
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
export function compileLook(def: LookDef): (r: number, g: number, b: number, out: V3) => void {
  const tone: Tone = { ...TONE, ...def.tone }
  const ev = def.layers?.ev ?? [0, 0, 0], ct = def.layers?.contrast ?? [1, 1, 1]
  const [fr, fg, fb] = [0, 1, 2].map((i) => curveTable({ ...tone, contrast: tone.contrast * ct[i] }, ev[i]))
  const [ts, tm, th] = [def.shadows, def.midtones, def.highlights].map((t) => (t ? [Math.cos(t[0] * DEG) * t[1] * 0.01, Math.sin(t[0] * DEG) * t[1] * 0.01] : [0, 0]))
  const tinted = !!(def.shadows || def.midtones || def.highlights)
  const split = (L: number, i: 0 | 1): number => {
    const s = (1 - smoothstep(0.15, 0.75, L)) * smoothstep(0, 0.22, L), h = smoothstep(0.45, 0.95, L) * (1 - 0.55 * smoothstep(0.93, 1, L)), m = 4 * L * (1 - L)
    return s * ts[i] + m * tm[i] + h * th[i]
  }

  if (def.mono) {
    const sum = def.mono[0] + def.mono[1] + def.mono[2], [wr, wg, wb] = def.mono.map((x) => x / sum)
    return (r, g, b, out) => {
      const v = fg(wr * r + wg * g + wb * b)
      if (!tinted) { out[0] = out[1] = out[2] = encode(v); return }
      const L = Math.cbrt(v)
      write(compressGamut(fromOklab([L, split(L, 0), split(L, 1)])), out)
    }
  }

  const sat = def.sat ?? 1, [s0, s1, s2] = def.satTone ?? [1, 1, 1], roll = def.rolloff ?? 0.15
  // with crossed layers a grey is tinted on purpose, so its (meaningless) scene hue must not steer the result
  const keep = def.layers ? 0 : def.hueKeep ?? 0.75
  const bh = bandTable(def, 'h'), bs = bandTable(def, 's'), bl = bandTable(def, 'l'), scene: V3 = [0, 0, 0], q: V3 = [0, 0, 0]
  return (r, g, b, out) => {
    q[0] = r; q[1] = g; q[2] = b
    const y = luma(q) * INSET
    q[0] = r * (1 - INSET) + y; q[1] = g * (1 - INSET) + y; q[2] = b * (1 - INSET) + y
    toOklab(q, scene)
    // film curve per layer
    q[0] = fr(q[0]); q[1] = fg(q[1]); q[2] = fb(q[2])
    toOklab(q, q)
    let L = q[0], A = q[1], B = q[2], C = Math.sqrt(A * A + B * B)
    const c = C
    if (C > 1e-7) {
      // steer the direction back toward the scene hue, keep the curve's chroma
      const c0 = Math.sqrt(scene[1] * scene[1] + scene[2] * scene[2])
      if (c0 > 1e-7) {
        const a0 = A / C * (1 - keep) + scene[1] / c0 * keep, b0 = B / C * (1 - keep) + scene[2] / c0 * keep, d = Math.sqrt(a0 * a0 + b0 * b0)
        if (d > 1e-3) { A = a0 / d * C; B = b0 / d * C }
      }
      let h = Math.atan2(B, A) / DEG
      if (h < 0) h += 360
      const cw = smoothstep(0, 0.09, C)
      const st = L < 0.5 ? s0 + (s1 - s0) * smoothstep(0.1, 0.5, L) : s1 + (s2 - s1) * smoothstep(0.5, 0.95, L)
      C *= sat * st * (1 + at(bs, h))
      C = C / (1 + roll * (C / 0.22) ** 2)
      L *= 1 + at(bl, h) * cw * (1 - smoothstep(0.85, 1, L))
      if (bh) { h += at(bh, h) * cw; A = Math.cos(h * DEG) * C; B = Math.sin(h * DEG) * C } else { A *= C / c; B *= C / c }
    }
    if (tinted) { A += split(L, 0); B += split(L, 1) }
    q[0] = L; q[1] = A; q[2] = B
    write(compressGamut(fromOklab(q, q)), out)
  }
}

const LOOK_SIZE = 33
export function buildLut(def: LookDef): LookLut {
  // linear value at each lattice step; the first step stands in for black
  const f = compileLook(def), n = LOOK_SIZE, ax = Array.from({ length: n }, (_, i) => lookDecode(i / (n - 1))), data = new Float32Array(n ** 3 * 3), out: V3 = [0, 0, 0]
  let o = 0
  for (const b of ax) for (const g of ax) for (const r of ax) { f(r, g, b, out); data.set(out, o); o += 3 }
  return { size: n, data, mono: !!def.mono }
}
