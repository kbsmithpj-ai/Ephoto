/** EditParams -> clamped numbers for the shaders. Pure. */
import type { CurvePoints, EditParams, LocalAdjust, Mask } from '../types/edits'
import { HSL_CHANNELS } from '../types/edits'
import type { PhotoInfo } from '../types/models'
import type { M3 } from './math'
import { bandWeights, calibrationMatrix, clamp, curveTable, ID3, lerpTable, mul3, num, parametricTable, wbMatrix, wheelDir } from './math'
import { TAB_W } from './shaders'

const pct = (x: unknown, lo = -100, hi = 100) => clamp(num(x), lo, hi) / 100

export interface ToneParams {
  pre: M3; exposure: number
  tone: number[]; pres: number[]; col: number[]
  hue: boolean; bw: boolean; curve: boolean
  glow: [number, number]
  grade: number[]; gradeR: number[]; fade: number
  vig: number[]; vigR: number[]
  look: number
}

export function toneParams(e: EditParams, info: PhotoInfo): ToneParams {
  const b = e.basic, v = e.effects.vignette, g = e.grade
  const wb = e.wb.mode === 'asShot' ? info.asShot : e.wb.mode === 'auto' ? info.autoWb : { temp: num(e.wb.temp, info.asShot.temp), tint: num(e.wb.tint, info.asShot.tint) }
  const cal = calibrationMatrix(e.calibration), m = wbMatrix(info, wb.temp, wb.tint)
  const wheels = [g.shadows, g.midtones, g.highlights, g.global].map((w) => { const d = wheelDir(w.hue), s = pct(w.sat, 0) * 0.13; return [d[0] * s, d[1] * s, pct(w.lum) * 0.16] })
  const gradeOn = wheels.some((w) => w.some((x) => Math.abs(x) > 1e-6))
  const blend = pct(g.blending, 0), pivot = 0.52 - pct(g.balance) * 0.22, half = 0.16
  const mid = (0.3 + 1.35 * pct(v.midpoint, 0)) * (1 + 0.22 * Math.min(0, pct(v.roundness))), wide = 0.02 + 1.4 * pct(v.feather, 0)
  const hslOn = HSL_CHANNELS.some((c) => num(e.hsl.hue[c]) || num(e.hsl.sat[c]) || num(e.hsl.lum[c]))
  return {
    pre: cal === ID3 ? m : mul3(cal, m),
    exposure: clamp(num(b.exposure), -10, 10),
    tone: [pct(b.highlights), pct(b.shadows), pct(b.whites), pct(b.blacks)],
    pres: [pct(b.contrast), pct(b.texture), pct(b.clarity), pct(b.dehaze)],
    col: [pct(b.vibrance), pct(b.saturation), clamp(num(e.detail.sharpen.amount), 0, 150) / 100, pct(e.calibration.shadowTint)],
    hue: hslOn, bw: !!e.bw.enabled,
    curve: !isIdentity(e.curve.rgb) || !isIdentity(e.curve.r) || !isIdentity(e.curve.g) || !isIdentity(e.curve.b) || Object.values(e.curve.parametric).some((x) => num(x) !== 0),
    glow: [pct(e.effects.halation, 0), pct(e.effects.bloom, 0)],
    grade: wheels.flatMap((w) => [...w, gradeOn ? 1 : 0]),
    gradeR: [pivot - half, pivot, pivot + half, 0.05 + 0.42 * blend],
    fade: pct(e.effects.fade, 0),
    vig: [pct(v.amount), pct(v.roundness), pct(v.highlights, 0), num(v.amount) !== 0 ? 1 : 0],
    vigR: [Math.max(0, mid - wide / 2), mid + wide / 2, 0, 0],
    look: clamp(num(e.look.amount, 100), 0, 200) / 100,
  }
}
const isIdentity = (p: CurvePoints | undefined) => !Array.isArray(p) || p.length < 2 || p.every((q) => Math.abs(q[0] - q[1]) < 1e-6) && p[0][0] <= 1e-6 && p[p.length - 1][0] >= 1 - 1e-6

/** RGBA row: r, g, b channel curves and the master curve in alpha */
export function curveRow(e: EditParams): Float32Array {
  const out = new Float32Array(TAB_W * 4), P = parametricTable(e.curve.parametric, TAB_W), M = curveTable(e.curve.rgb, 512), C = [e.curve.r, e.curve.g, e.curve.b].map((c) => curveTable(c, 512))
  for (let i = 0; i < TAB_W; i++) { for (let c = 0; c < 3; c++) out[i * 4 + c] = lerpTable(C[c], i / (TAB_W - 1)); out[i * 4 + 3] = lerpTable(M, P[i]) }
  return out
}
/** RGBA per degree of Oklab hue: hue shift (rad), chroma factor, lightness (EV), b&w weight (EV) */
export function hueRow(e: EditParams): Float32Array {
  const out = new Float32Array(TAB_W * 4), at = (o: Record<string, number>) => HSL_CHANNELS.map((c) => pct(o[c]))
  const H = at(e.hsl.hue), S = at(e.hsl.sat), L = at(e.hsl.lum), B = at(e.bw.mix)
  for (let d = 0; d < 362; d++) {
    const w = bandWeights(d), mix = (v: number[]) => v.reduce((s, x, i) => s + x * w[i], 0), s = mix(S)
    out[d * 4] = mix(H) * 32 * Math.PI / 180; out[d * 4 + 1] = Math.max(0, s > 0 ? 1 + s * 0.95 : 1 + s); out[d * 4 + 2] = mix(L) * 1.1; out[d * 4 + 3] = mix(B) * 1.6
  }
  return out
}

/** mask sliders packed the way the main shader reads them; null when the mask changes nothing */
export function maskAdjust(a: LocalAdjust, amount: number): { adj: number[]; noise: number } | null {
  const k = clamp(num(amount, 100), 0, 200) / 100, d = wheelDir(a.colorHue), s = pct(a.colorSat, 0)
  const adj = [clamp(num(a.exposure), -8, 8), pct(a.contrast), pct(a.highlights), pct(a.shadows), pct(a.whites), pct(a.blacks), pct(a.temp), pct(a.tint),
    pct(a.texture), pct(a.clarity), pct(a.dehaze), pct(a.saturation), clamp(num(a.hue), -180, 180) / 180, pct(a.sharpness), d[0] * s, d[1] * s].map((x) => x * k)
  const noise = pct(a.noise) * k
  return k && (noise || adj.some((x) => Math.abs(x) > 1e-7)) ? { adj, noise } : null
}
export const activeMasks = (e: EditParams): Mask[] => (Array.isArray(e.masks) ? e.masks : []).filter((m) => m && m.enabled !== false && Array.isArray(m.components) && m.components.length > 0)
