/** Small colour toolkit behind the looks. Pure maths, DOM-free. All matrices are row-major 3x3. */
export type Vec3 = [number, number, number]

export const mul3 = (a: number[], b: number[]): number[] => {
  const o = new Array<number>(9)
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]
  return o
}
export const inv3 = (m: number[]): number[] => {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C
  return [A, c * h - b * i, b * f - c * e, B, a * i - c * g, c * d - a * f, C, b * g - a * h, a * e - b * d].map((x) => x / det)
}
export const apply3 = (m: number[], v: Vec3): Vec3 => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
]

const REC2020_TO_XYZ = [0.6369580483, 0.1446169036, 0.1688809752, 0.2627002120, 0.6779980715, 0.0593017165, 0, 0.0280726930, 1.0609850577]
const SRGB_TO_XYZ = [0.4123907993, 0.3575843394, 0.1804807884, 0.2126390059, 0.7151686788, 0.0721923154, 0.0193308187, 0.1191947798, 0.9505321522]
const XYZ_TO_LMS = [0.8189330101, 0.3618667424, -0.1288597137, 0.0329845436, 0.9293118715, 0.0361456387, 0.0482003018, 0.2643662691, 0.6338517070]
const LMS_TO_LAB = [0.2104542553, 0.7936177850, -0.0040720468, 1.9779984951, -2.4285922050, 0.4505937099, 0.0259040371, 0.7827717662, -0.8086757660]

/** make D65 white land exactly on LMS 1,1,1 so neutrals carry no residual chroma */
const unitRows = (m: number[]): number[] => m.map((v, i) => { const r = Math.floor(i / 3) * 3; return v / (m[r] + m[r + 1] + m[r + 2]) })
export const REC2020_TO_LMS = unitRows(mul3(XYZ_TO_LMS, REC2020_TO_XYZ))
export const LMS_TO_REC2020 = inv3(REC2020_TO_LMS)
export const LAB_TO_LMS = inv3(LMS_TO_LAB)
export const REC2020_TO_SRGB = unitRows(mul3(inv3(SRGB_TO_XYZ), REC2020_TO_XYZ))
export const SRGB_TO_REC2020 = inv3(REC2020_TO_SRGB)
/** Rec.2020 luminance weights */
export const LUMA: Vec3 = [0.2627, 0.678, 0.0593]

export const srgbEncode = (x: number): number => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)
export const srgbDecode = (y: number): number => (y <= 0.04045 ? y / 12.92 : ((y + 0.055) / 1.055) ** 2.4)
export const smoothstep = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t) }

/** linear Rec.2020 -> Oklab */
export function toOklab(r: number, g: number, b: number): Vec3 {
  const m = REC2020_TO_LMS, k = LMS_TO_LAB
  const l = Math.cbrt(m[0] * r + m[1] * g + m[2] * b), n = Math.cbrt(m[3] * r + m[4] * g + m[5] * b), s = Math.cbrt(m[6] * r + m[7] * g + m[8] * b)
  return [k[0] * l + k[1] * n + k[2] * s, k[3] * l + k[4] * n + k[5] * s, k[6] * l + k[7] * n + k[8] * s]
}
/** Oklab -> linear Rec.2020 (may be out of 0..1) */
export function fromOklab(L: number, A: number, B: number): Vec3 {
  const k = LAB_TO_LMS, m = LMS_TO_REC2020
  const l = (k[0] * L + k[1] * A + k[2] * B) ** 3, n = (k[3] * L + k[4] * A + k[5] * B) ** 3, s = (k[6] * L + k[7] * A + k[8] * B) ** 3
  return [m[0] * l + m[1] * n + m[2] * s, m[3] * l + m[4] * n + m[5] * s, m[6] * l + m[7] * n + m[8] * s]
}

/**
 * Bring a linear RGB colour into 0..1 by mixing toward grey of the same luminance, with a soft knee,
 * so saturated reds and blues roll off instead of clipping one channel and changing hue. Mutates v.
 */
export function compressGamut(v: Vec3, luma: Vec3 = LUMA, knee = 0.9): Vec3 {
  const y = Math.min(1, Math.max(0, luma[0] * v[0] + luma[1] * v[1] + luma[2] * v[2]))
  let d = 0
  for (let i = 0; i < 3; i++) {
    const c = v[i] - y
    const q = c > 0 ? c / Math.max(1 - y, 1e-6) : -c / Math.max(y, 1e-6)
    if (q > d) d = q
  }
  if (d > knee) {
    const t = (knee + (1 - knee) * (1 - Math.exp(-(d - knee) / (1 - knee)))) / d
    for (let i = 0; i < 3; i++) v[i] = y + (v[i] - y) * t
  }
  for (let i = 0; i < 3; i++) v[i] = v[i] < 0 ? 0 : v[i] > 1 ? 1 : v[i]
  return v
}

/** Filmic curve in "EV around mid grey" -> display-encoded 0..1. Toe and shoulder are independent; always monotonic. */
export interface Tone {
  /** display-encoded value of 18 % grey */ mid: number
  /** encoded units per EV at mid grey (0.15 = no added contrast) */ contrast: number
  /** knee hardness, ~1.5 long and soft .. 5 short and hard */ toe: number; shoulder: number
  /** output at the bottom / top */ black: number; white: number
}
export function filmic(ev: number, t: Tone): number {
  const up = ev >= 0
  const span = up ? t.white - t.mid : t.mid - t.black, p = up ? t.shoulder : t.toe
  const u = (Math.abs(ev) * t.contrast) / span
  const f = u / (1 + u ** p) ** (1 / p)
  return Math.min(1, Math.max(0, up ? t.mid + span * f : t.mid - span * f))
}

/** Trilinear sample of a lattice at 0..1 coordinates (r fastest). */
export function sampleLattice(data: ArrayLike<number>, size: number, r: number, g: number, b: number, out: Vec3): Vec3 {
  const n = size - 1
  const x = Math.min(1, Math.max(0, r)) * n, y = Math.min(1, Math.max(0, g)) * n, z = Math.min(1, Math.max(0, b)) * n
  const i = Math.min(n - 1, x | 0), j = Math.min(n - 1, y | 0), k = Math.min(n - 1, z | 0), fx = x - i, fy = y - j, fz = z - k
  const p = (i + (j + k * size) * size) * 3, dy = size * 3, dz = size * size * 3
  for (let c = 0; c < 3; c++) {
    const q = p + c
    const a = data[q] + (data[q + 3] - data[q]) * fx, d = data[q + dy] + (data[q + dy + 3] - data[q + dy]) * fx
    const e = data[q + dz] + (data[q + dz + 3] - data[q + dz]) * fx, f = data[q + dz + dy] + (data[q + dz + dy + 3] - data[q + dz + dy]) * fx
    const u = a + (d - a) * fy
    out[c] = u + (e + (f - e) * fy - u) * fz
  }
  return out
}
