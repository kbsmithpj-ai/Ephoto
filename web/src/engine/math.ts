/** Pure colour / curve maths shared by the engine and the UI. No DOM, no GL. Matrices are row-major 3x3. Formulas: docs/COLOR.md */
import type { CurvePoints, HslChannel } from '../types/edits'
import { HSL_CHANNELS } from '../types/edits'
import type { PhotoInfo } from '../types/models'

export type M3 = number[]
export type V3 = [number, number, number]

export const clamp = (x: number, a: number, b: number): number => (x < a ? a : x > b ? b : x)
/** finite number or fallback: odd edit values must never reach the GPU as NaN */
export const num = (x: unknown, d = 0): number => (typeof x === 'number' && Number.isFinite(x) ? x : d)
/** slider value -> fraction */
export const pct = (x: unknown, lo = -100, hi = 100, missing = 0): number => clamp(num(x, missing), lo, hi) / 100
/** a size in whole pixels, never nothing */
export const whole = (x: number): number => Math.max(1, Math.round(x))
/** where `below` turns false between a and b, by halving */
export function bisect(a: number, b: number, steps: number, below: (x: number) => boolean): number {
  for (let i = 0; i < steps; i++) { const m = (a + b) / 2; if (below(m)) a = m; else b = m }
  return (a + b) / 2
}
/** cubic from a to b with slopes sa and sb; t runs 0..1 over a width of h */
export function hermite(t: number, h: number, a: number, sa: number, b: number, sb: number): number {
  const t2 = t * t, t3 = t2 * t
  return (2 * t3 - 3 * t2 + 1) * a + (t3 - 2 * t2 + t) * h * sa + (3 * t2 - 2 * t3) * b + (t3 - t2) * h * sb
}
export const smoothstep = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t) }

export const ID3: M3 = [1, 0, 0, 0, 1, 0, 0, 0, 1]
/** in GLSL's order, column by column */
export const columns = (m: M3): M3 => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]
export const mul3 = (a: M3, b: M3): M3 => {
  const o = new Array<number>(9)
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]
  return o
}
export const inv3 = (m: M3): M3 => {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C
  return [A, c * h - b * i, b * f - c * e, B, a * i - c * g, c * d - a * f, C, b * g - a * h, a * e - b * d].map((x) => x / det)
}
/** m · v. Loops over many colours pass `out` (may be v itself) so nothing is allocated */
export function app3(m: M3, v: ArrayLike<number>, out: V3 = [0, 0, 0]): V3 {
  const x = v[0], y = v[1], z = v[2]
  out[0] = m[0] * x + m[1] * y + m[2] * z; out[1] = m[3] * x + m[4] * y + m[5] * z; out[2] = m[6] * x + m[7] * y + m[8] * z
  return out
}
/** per-channel scale from b to a */
const scale3 = (a: V3, b: V3): M3 => [a[0] / b[0], 0, 0, 0, a[1] / b[1], 0, 0, 0, a[2] / b[2]]

/** samples in every lookup table the shaders read */
export const TAB_W = 1024

// ---------------------------------------------------------------- spaces
export const WORK_TO_XYZ: M3 = [0.6369580483012914, 0.14461690358620832, 0.1688809751641721, 0.2627002120112671, 0.6779980715188708, 0.05930171646986196, 0, 0.028072693049087428, 1.060985057710791]
const SRGB_TO_XYZ: M3 = [0.41239079926595934, 0.357584339383878, 0.1804807884018343, 0.21263900587151027, 0.715168678767756, 0.07219231536073371, 0.01933081871559182, 0.11919477979462598, 0.9505321522496607]
const P3_TO_XYZ: M3 = [0.4865709486482162, 0.26566769316909306, 0.1982172852343625, 0.2289745640697488, 0.6917385218365064, 0.079286914093745, 0, 0.04511338185890264, 1.043944368900976]
const ADOBE_TO_XYZ: M3 = [0.5766690429101305, 0.1855582379065463, 0.1882286462349947, 0.29734497525053605, 0.6273635662554661, 0.07529145849399788, 0.02703136138641234, 0.07068885253582723, 0.9913375368376388]
const unitRows = (m: M3): M3 => m.map((v, i) => { const r = Math.floor(i / 3) * 3; return v / (m[r] + m[r + 1] + m[r + 2]) })
export type OutSpace = 'srgb' | 'display-p3' | 'adobe-rgb'
export const WORK_TO_OUT: Record<OutSpace, M3> = {
  srgb: unitRows(mul3(inv3(SRGB_TO_XYZ), WORK_TO_XYZ)),
  'display-p3': unitRows(mul3(inv3(P3_TO_XYZ), WORK_TO_XYZ)),
  'adobe-rgb': unitRows(mul3(inv3(ADOBE_TO_XYZ), WORK_TO_XYZ)),
}
export const SRGB_TO_WORK = inv3(WORK_TO_OUT.srgb)
const XYZ_TO_LMS: M3 = [0.8189330101, 0.3618667424, -0.1288597137, 0.0329845436, 0.9293118715, 0.0361456387, 0.0482003018, 0.2643662691, 0.633851707]
export const LMS_TO_LAB: M3 = [0.2104542553, 0.793617785, -0.0040720468, 1.9779984951, -2.428592205, 0.4505937099, 0.0259040371, 0.7827717662, -0.808675766]
export const WORK_TO_LMS = unitRows(mul3(XYZ_TO_LMS, WORK_TO_XYZ))
export const LMS_TO_WORK = inv3(WORK_TO_LMS)
export const LAB_TO_LMS = inv3(LMS_TO_LAB)
export const LUMA: V3 = [0.2627, 0.678, 0.0593]
export const luma = (c: ArrayLike<number>): number => LUMA[0] * c[0] + LUMA[1] * c[1] + LUMA[2] * c[2]
export const srgbEncode = (x: number): number => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)
export const srgbDecode = (y: number): number => (y <= 0.04045 ? y / 12.92 : ((y + 0.055) / 1.055) ** 2.4)
/** linear Rec.2020 -> Oklab */
export function toOklab(c: ArrayLike<number>, out?: V3): V3 {
  const l = app3(WORK_TO_LMS, c, out)
  l[0] = Math.cbrt(l[0]); l[1] = Math.cbrt(l[1]); l[2] = Math.cbrt(l[2])
  return app3(LMS_TO_LAB, l, l)
}
/** Oklab -> linear Rec.2020 (may be out of 0..1) */
export function fromOklab(lab: ArrayLike<number>, out?: V3): V3 {
  const l = app3(LAB_TO_LMS, lab, out)
  l[0] **= 3; l[1] **= 3; l[2] **= 3
  return app3(LMS_TO_WORK, l, l)
}

/** Oklab chroma direction (unit) for a colour-wheel hue: 0 red, 60 yellow, 120 green, 240 blue */
export function wheelDir(hue: number): [number, number] {
  const h = (((num(hue) % 360) + 360) % 360) / 60, x = 1 - Math.abs((h % 2) - 1)
  const c = h < 1 ? [1, x, 0] : h < 2 ? [x, 1, 0] : h < 3 ? [0, 1, x] : h < 4 ? [0, x, 1] : h < 5 ? [x, 0, 1] : [1, 0, x]
  const [, a, b] = toOklab(app3(SRGB_TO_WORK, c.map(srgbDecode)))
  const n = Math.hypot(a, b)
  return [a / n, b / n]
}

// ---------------------------------------------------------------- white balance
const UN = [0.860117757, 1.54118254e-4, 1.28641212e-7], UD = [1, 8.42420235e-4, 7.08145163e-7]
const VN = [0.317398726, 4.22806245e-5, 4.20481691e-8], VD = [1, -2.89741816e-5, 1.61456053e-7]
const ratio = (n: number[], d: number[], t: number): [number, number] => {
  const a = n[0] + t * (n[1] + t * n[2]), b = d[0] + t * (d[1] + t * d[2])
  return [a / b, ((n[1] + 2 * t * n[2]) * b - a * (d[1] + 2 * t * d[2])) / (b * b)]
}
const locus = (t: number): [number, number, number, number] => { const [u, du] = ratio(UN, UD, t), [v, dv] = ratio(VN, VD, t); return [u, v, du, dv] }

function tempTintToXyz(temp: number, tint: number): V3 {
  const [u0, v0, du, dv] = locus(clamp(num(temp, 5500), 2000, 50000)), L = Math.hypot(du, dv), d = num(tint) / 3000
  const u = u0 + d * dv / L, v = v0 - d * du / L
  return [1.5 * u / v, 1, (2 - 0.5 * u - 5 * v) / v]
}
function xyzToTempTint(xyz: ArrayLike<number>): { temp: number; tint: number } {
  const s = xyz[0] + 15 * xyz[1] + 3 * xyz[2], u = 4 * xyz[0] / s, v = 6 * xyz[1] / s
  const g = (m: number) => { const [lu, lv, du, dv] = locus(1e6 / m); return (u - lu) * du + (v - lv) * dv }
  const lo = 20, hi = 500, n = 48, ms = Array.from({ length: n + 1 }, (_, i) => lo + (hi - lo) * i / n)
  let bi = 0, best = Infinity
  ms.forEach((m, i) => { const [lu, lv] = locus(1e6 / m), d = (u - lu) ** 2 + (v - lv) ** 2; if (d < best) { best = d; bi = i } })
  const a = ms[Math.max(bi - 1, 0)], b = ms[Math.min(bi + 1, n)], m = g(a) >= 0 ? a : g(b) <= 0 ? b : bisect(a, b, 50, (x) => g(x) < 0)
  const t = 1e6 / m, [lu, lv, du, dv] = locus(t)
  return { temp: t, tint: clamp(3000 * ((u - lu) * dv - (v - lv) * du) / Math.hypot(du, dv), -150, 150) }
}
export function tempTintToMul(temp: number, tint: number, xyzToCam: M3): V3 {
  const c = app3(xyzToCam, tempTintToXyz(temp, tint)), r = Math.max(c[0], 0.02 * c[1]), b = Math.max(c[2], 0.02 * c[1])
  return [c[1] / r, 1, c[1] / b]
}
const BRADFORD: M3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296]
const D65: V3 = [0.3127 / 0.329, 1, (1 - 0.3127 - 0.329) / 0.329]

type WbInfo = Pick<PhotoInfo, 'camToWork' | 'xyzToCam' | 'asShot'>
/** work-space matrix that re-balances as-shot pixels to temp / tint */
export function wbMatrix(info: WbInfo, temp: number, tint: number): M3 {
  if (Math.abs(temp - info.asShot.temp) < 1e-6 && Math.abs(tint - info.asShot.tint) < 1e-6) return ID3
  if (info.camToWork && info.xyzToCam) {
    const a = tempTintToMul(temp, tint, info.xyzToCam), b = tempTintToMul(info.asShot.temp, info.asShot.tint, info.xyzToCam)
    return mul3(mul3(info.camToWork, scale3(a, b)), inv3(info.camToWork))
  }
  const s = app3(BRADFORD, tempTintToXyz(temp, tint)), d = app3(BRADFORD, tempTintToXyz(info.asShot.temp, info.asShot.tint))
  const A = mul3(mul3(inv3(BRADFORD), scale3(d, s)), BRADFORD)
  return mul3(mul3(inv3(WORK_TO_XYZ), A), WORK_TO_XYZ)
}
/** White balance picker: temp / tint that make this as-shot linear work colour (Engine.pick().linear) neutral. null when the pixel is too dark or clipped to nothing */
export function wbFromPixel(info: WbInfo, p: ArrayLike<number>): { temp: number; tint: number } | null {
  if (!(p[0] > 1e-5 && p[1] > 1e-5 && p[2] > 1e-5)) return null
  if (info.camToWork && info.xyzToCam) {
    const n = app3(inv3(info.camToWork), p), a = tempTintToMul(info.asShot.temp, info.asShot.tint, info.xyzToCam)
    if (Math.min(...n) <= 1e-6) return null
    const mul = [a[0] / n[0], a[1] / n[1], a[2] / n[2]]
    return xyzToTempTint(app3(inv3(info.xyzToCam), mul.map((m) => mul[1] / m)))
  }
  const d = app3(BRADFORD, tempTintToXyz(info.asShot.temp, info.asShot.tint)), q = app3(BRADFORD, app3(WORK_TO_XYZ, p)), w = app3(BRADFORD, D65)
  return xyzToTempTint(app3(inv3(BRADFORD), [d[0] * q[0] / w[0], d[1] * q[1] / w[1], d[2] * q[2] / w[2]]))
}

// ---------------------------------------------------------------- calibration
/** white-preserving matrix that rotates (hue) and stretches (sat) the three primaries. Inputs -100..100 */
export function calibrationMatrix(c: { redHue: number; redSat: number; greenHue: number; greenSat: number; blueHue: number; blueSat: number }): M3 {
  const v = [[c.redHue, c.redSat], [c.greenHue, c.greenSat], [c.blueHue, c.blueSat]].map((p) => p.map((x) => pct(x)))
  if (v.every((p) => p[0] === 0 && p[1] === 0)) return ID3
  const cols = v.map(([h, s], i) => {
    const e = [0, 0, 0]
    e[i] = 1
    // hue: lean on the next (+) or previous (-) primary
    e[(i + (h > 0 ? 1 : 2)) % 3] += Math.abs(h) * 0.22
    // saturation: move away from / toward grey
    const g = 1 / 3, k = 1 + s * (s > 0 ? 0.3 : 0.55)
    return e.map((x) => g + (x - g) * k)
  })
  return unitRows([0, 1, 2].flatMap((r) => cols.map((c) => c[r])))
}

// ---------------------------------------------------------------- curves
/** Monotone-friendly cubic through control points, sampled at n steps over 0..1. The curve editor should draw exactly this. */
export function curveTable(points: CurvePoints | undefined, n = 256): Float32Array {
  let p = (Array.isArray(points) ? points : []).filter((q) => Array.isArray(q) && Number.isFinite(q[0]) && Number.isFinite(q[1])).map((q) => [clamp(q[0], 0, 1), clamp(q[1], 0, 1)]).sort((a, b) => a[0] - b[0])
  p = p.filter((q, i) => i === 0 || q[0] - p[i - 1][0] > 1e-5)
  if (p.length < 2) return Float32Array.from({ length: n }, (_, i) => i / (n - 1))
  const k = p.length, d: number[] = [], m: number[] = []
  for (let i = 0; i < k - 1; i++) d[i] = (p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0])
  m[0] = m[k - 1] = d[0]
  for (let i = 1; i < k - 1; i++) {
    const h0 = p[i][0] - p[i - 1][0], h1 = p[i + 1][0] - p[i][0]
    m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] * h1 + d[i] * h0) / (h0 + h1)
  }
  if (k > 2) { m[0] = 1.5 * d[0] - 0.5 * m[1]; m[k - 1] = 1.5 * d[k - 2] - 0.5 * m[k - 2] }
  for (let i = 0; i < k - 1; i++) {
    if (d[i] === 0) { m[i] = m[i + 1] = 0; continue }
    const a = m[i] / d[i], b = m[i + 1] / d[i]
    if (a < 0) m[i] = 0
    if (b < 0) m[i + 1] = 0
    const s = a * a + b * b
    if (s > 9) { const f = 3 / Math.sqrt(s); m[i] = f * a * d[i]; m[i + 1] = f * b * d[i] }
  }
  let j = 0
  return Float32Array.from({ length: n }, (_, i) => {
    const x = i / (n - 1)
    if (x <= p[0][0]) return p[0][1]
    if (x >= p[k - 1][0]) return p[k - 1][1]
    while (x > p[j + 1][0]) j++
    const h = p[j + 1][0] - p[j][0]
    return clamp(hermite((x - p[j][0]) / h, h, p[j][1], m[j], p[j + 1][1], m[j + 1]), 0, 1)
  })
}
const bump = (p: number, q: number) => { const x = p / (p + q), n = x ** p * (1 - x) ** q; return (t: number) => (t <= 0 || t >= 1 ? 0 : (t ** p * (1 - t) ** q) / n) }
const REGION = { shadows: bump(1.15, 5.2), darks: bump(2.1, 3.5), lights: bump(3.5, 2.1), highlights: bump(5.2, 1.15) }
/** region sliders -100..100 -> curve over display-encoded 0..1; always monotonic */
export function parametricTable(p: { shadows: number; darks: number; lights: number; highlights: number }, n = 256): Float32Array {
  const s = pct(p.shadows) * 0.07, d = pct(p.darks) * 0.115, l = pct(p.lights) * 0.115, h = pct(p.highlights) * 0.07
  let run = 0
  return Float32Array.from({ length: n }, (_, i) => {
    const x = i / (n - 1)
    return run = Math.max(run, clamp(x + s * REGION.shadows(x) + d * REGION.darks(x) + l * REGION.lights(x) + h * REGION.highlights(x), 0, 1))
  })
}
export const lerpTable = (t: ArrayLike<number>, x: number): number => { const f = clamp(x, 0, 1) * (t.length - 1), i = Math.min(t.length - 2, Math.floor(f)); return t[i] + (t[i + 1] - t[i]) * (f - i) }

// ---------------------------------------------------------------- colour mixer
/** Oklab hue centres (degrees) of the eight mixer bands */
export const BAND_HUES: Record<HslChannel, number> = { red: 25, orange: 55, yellow: 100, green: 142, aqua: 195, blue: 255, purple: 300, magenta: 345 }
/** weights of the eight bands at an Oklab hue; two non-zero neighbours that sum to 1 */
export function bandWeights(hueDeg: number): number[] {
  const h = ((hueDeg % 360) + 360) % 360, w = new Array<number>(8).fill(0), c = HSL_CHANNELS.map((k) => BAND_HUES[k])
  // below the first centre: between the last band and the first
  const i = h < c[0] ? 7 : c.filter((x) => h >= x).length - 1, j = (i + 1) % 8, span = (c[j] - c[i] + 360) % 360, x = ((h - c[i] + 360) % 360) / span, s = 0.5 - 0.5 * Math.cos(Math.PI * x)
  w[i] = 1 - s; w[j] = s
  return w
}
/** which mixer band(s) a linear work colour belongs to: for the on-image targeted adjustment tool */
export const bandsOf = (linear: ArrayLike<number>): Record<HslChannel, number> => {
  const [, a, b] = toOklab(linear), w = bandWeights(Math.atan2(b, a) * 180 / Math.PI)
  return Object.fromEntries(HSL_CHANNELS.map((k, i) => [k, w[i]])) as Record<HslChannel, number>
}

// ---------------------------------------------------------------- tone
/** Filmic curve. Toe and shoulder are independent; always monotonic. */
export interface Tone {
  /** display-encoded value of 18 % grey */ mid: number
  /** encoded units per EV at mid grey (0.15 = no added contrast) */ contrast: number
  /** knee hardness, ~1.5 long and soft .. 5 short and hard */ toe: number; shoulder: number
  /** output at the bottom / top */ black: number; white: number
}
/** default display curve (close to looks/ 'standard') */
const DISPLAY: Tone = { mid: 0.461, contrast: 0.185, toe: 3, shoulder: 4, black: 0.004, white: 1.005 }
/** EV around 18 % grey -> display-encoded 0..1 */
export function filmic(ev: number, t = DISPLAY): number {
  const up = ev >= 0, span = up ? t.white - t.mid : t.mid - t.black, p = up ? t.shoulder : t.toe, u = Math.abs(ev) * t.contrast / span, f = u / (1 + u ** p) ** (1 / p)
  return clamp(up ? t.mid + span * f : t.mid - span * f, 0, 1)
}
/** Curve used to unroll already-rendered files (JPEG, TIFF): like filmic() but reaches exactly 1 at +4.5 EV and 0 at -9 EV, so it can be inverted */
export const FLAT_WHITE_EV = 4.5
export function flatCurve(ev: number): number {
  const { mid } = DISPLAY, [end, value] = ev >= 0 ? [FLAT_WHITE_EV, 1] : [-9, 0], w = ev / end, k = (value - mid) / (filmic(end) - mid) - 1
  return w >= 1 ? value : mid + (filmic(ev) - mid) * (1 + k * w ** 3)
}
/** inverse of flatCurve, sampled over display-encoded 0..1 */
export const flatInverseTable = (n: number): Float32Array => Float32Array.from({ length: n }, (_, i) => bisect(-9, FLAT_WHITE_EV, 40, (ev) => flatCurve(ev) < i / (n - 1)))
let unroll: Float32Array | undefined
/** the inverse as every engine uses it, one table row long */
export const unrollTable = (): Float32Array => (unroll ??= flatInverseTable(TAB_W))

// ---------------------------------------------------------------- half floats
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer)
export function toHalf(x: number): number {
  f32[0] = x
  const v = u32[0], s = (v >>> 16) & 0x8000, e = (v >>> 23) & 0xff, m = v & 0x7fffff
  if (e === 255) return s | (m ? 0x7e00 : 0x7c00)
  const q = e - 112
  if (q >= 31) return s | 0x7bff
  if (q <= 0) { if (q < -10) return s; const mm = m | 0x800000, sh = 14 - q; return s | ((mm >> sh) + ((mm >> (sh - 1)) & 1)) }
  return Math.min(s | 0x7bff, (s | (q << 10) | (m >> 13)) + ((m >> 12) & 1))
}
export function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023
  return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? 0 : s * 65504) : s * (1 + m / 1024) * 2 ** (e - 15)
}
let halfLut: Float32Array | null = null
export const halfTable = (): Float32Array => (halfLut ??= Float32Array.from({ length: 65536 }, (_, i) => fromHalf(i)))
