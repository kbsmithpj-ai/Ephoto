/** What the looks need on top of the engine's colour maths. Pure, DOM-free. */
import type { V3 } from '../engine/math'
import { clamp, LUMA } from '../engine/math'

/**
 * Bring a linear RGB colour into 0..1 by mixing toward grey of the same luminance, with a soft knee,
 * so saturated reds and blues roll off instead of clipping one channel and changing hue. Mutates v.
 */
export function compressGamut(v: V3, luma: V3 = LUMA, knee = 0.9): V3 {
  const y = clamp(luma[0] * v[0] + luma[1] * v[1] + luma[2] * v[2], 0, 1)
  let d = 0
  for (let i = 0; i < 3; i++) { const c = v[i] - y; d = Math.max(d, c > 0 ? c / Math.max(1 - y, 1e-6) : -c / Math.max(y, 1e-6)) }
  const t = d > knee ? (knee + (1 - knee) * (1 - Math.exp(-(d - knee) / (1 - knee)))) / d : 1
  for (let i = 0; i < 3; i++) v[i] = clamp(t === 1 ? v[i] : y + (v[i] - y) * t, 0, 1)
  return v
}

/** Trilinear sample of a lattice at 0..1 coordinates (r fastest). */
export function sampleLattice(data: ArrayLike<number>, size: number, r: number, g: number, b: number, out: V3): V3 {
  const n = size - 1, x = clamp(r, 0, 1) * n, y = clamp(g, 0, 1) * n, z = clamp(b, 0, 1) * n
  const i = Math.min(n - 1, x | 0), j = Math.min(n - 1, y | 0), k = Math.min(n - 1, z | 0), fx = x - i, fy = y - j, fz = z - k
  const p = (i + (j + k * size) * size) * 3, dy = size * 3, dz = size * dy
  for (let c = 0; c < 3; c++) {
    const along = (q: number) => data[q] + (data[q + 3] - data[q]) * fx, q = p + c
    const a = along(q), e = along(q + dz), u = a + (along(q + dy) - a) * fy
    out[c] = u + (e + (along(q + dz + dy) - e) * fy - u) * fz
  }
  return out
}
