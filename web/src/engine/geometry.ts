/**
 * Geometry: source -> lens-corrected -> perspective -> turns / flips -> crop -> output pixels, and back.
 * Everything except the radial lens term is one homography, so shaders get a single 3x3 plus a 1D radial table.
 *
 * Lens plane: centred on the photo, unit = half the diagonal of the source.
 * photo = flip(turn(x)): quarter turns first, then flips as the viewer sees them.
 */
import type { EditParams } from '../types/edits'
import type { LensProfile } from '../types/models'
import type { ViewState } from './types'
import type { M3 } from './math'
import { clamp, inv3, mul3, num } from './math'

/** a rectangle of output pixels to render */
export interface Frame {
  w: number; h: number
  /** position on the canvas, top-left origin */ ox: number; oy: number
  /** output px per full-res photo px */ s: number
  /** position of the frame's corner inside the whole output, in output px */ x0: number; y0: number
}

export const LENS_N = 1024
/** the table covers radii 0..LENS_R half diagonals */
export const LENS_R = 1.5

/** Catmull-Rom through the profile knots, held flat beyond the ends */
function knotAt(knots: number[], v: number[], r: number): number {
  const n = Math.min(knots.length, v.length)
  if (!n) return 1
  if (r <= knots[0]) return v[0]
  if (r >= knots[n - 1]) { const s = n > 1 ? (v[n - 1] - v[n - 2]) / (knots[n - 1] - knots[n - 2]) : 0; return v[n - 1] + s * Math.min(r - knots[n - 1], 0.1) }
  let i = 0
  while (r > knots[i + 1]) i++
  const h = knots[i + 1] - knots[i], t = (r - knots[i]) / h
  const m0 = i > 0 ? (v[i + 1] - v[i - 1]) / (knots[i + 1] - knots[i - 1]) : 0, m1 = i < n - 2 ? (v[i + 2] - v[i]) / (knots[i + 2] - knots[i]) : (v[i + 1] - v[i]) / h
  const t2 = t * t, t3 = t2 * t
  return (2 * t3 - 3 * t2 + 1) * v[i] + (t3 - 2 * t2 + t) * h * m0 + (3 * t2 - 2 * t3) * v[i + 1] + (t3 - t2) * h * m1
}

export class Geometry {
  /** RGBA per radius: source radius / corrected radius, red scale, blue scale, vignetting gain. Alpha and CA are indexed by SOURCE radius. */
  readonly table = new Float32Array(LENS_N * 4)
  readonly hasCa: boolean
  readonly warps: boolean
  /** half diagonal of the source in full-res px */
  readonly hd: number
  /** full-res output size (exact, not rounded) */
  readonly outW: number; readonly outH: number
  /** lens plane -> output full-res px, and back */
  readonly toOut: M3; readonly fromOut: M3
  readonly key: string
  /** largest corrected radius up to which the lens mapping keeps increasing (strong manual corrections fold over beyond it) */
  private rTop = LENS_R

  constructor(readonly W: number, readonly H: number, edit: EditParams, lens: LensProfile | null, ignoreCrop = false) {
    const L = edit.lens, T = edit.transform, O = edit.orient
    this.key = JSON.stringify([W, H, L.profile, L.distortion, L.vignetting, L.ca, L.manualDistortion, L.manualVignette, T, O, ignoreCrop ? null : edit.crop, lens?.name ?? null])
    this.hd = Math.hypot(W, H) / 2
    const hx = W / 2 / this.hd, hy = H / 2 / this.hd
    // ---- radial table
    const p = L.profile ? lens : null
    const kd = clamp(num(L.distortion, 100), 0, 200) / 100, kv = clamp(num(L.vignetting, 100), 0, 200) / 100
    const md = clamp(num(L.manualDistortion), -100, 100) / 100, mv = clamp(num(L.manualVignette), -100, 100) / 100
    const manual = (r: number) => (md >= 0 ? 1 - 0.28 * md * r * r : (1 - 0.28 * md * r * r) / (1 - 0.28 * md))
    this.hasCa = !!p && L.ca && [...p.caRed, ...p.caBlue].some((x) => Math.abs(x - 1) > 1e-6)
    for (let i = 0; i < LENS_N; i++) {
      const r = (i / (LENS_N - 1)) * LENS_R, o = i * 4
      this.table[o] = Math.max(0.2, (p ? 1 + (knotAt(p.knots, p.distortion, r) - 1) * kd : 1) * manual(r))
      this.table[o + 1] = p && L.ca ? knotAt(p.knots, p.caRed, r) : 1
      this.table[o + 2] = p && L.ca ? knotAt(p.knots, p.caBlue, r) : 1
      const g = p ? 1 + (Math.max(knotAt(p.knots, p.vignetting, r), 0.1) - 1) * kv : 1
      this.table[o + 3] = Math.max(0.05, g) * 2 ** (1.6 * mv * Math.min(r, 1.1) ** 3)
    }
    this.warps = this.hasCa || Array.from({ length: LENS_N }, (_, i) => this.table[i * 4]).some((x) => Math.abs(x - 1) > 1e-7)
    for (let i = 1, p = 0; i < LENS_N; i++) { const r = (i / (LENS_N - 1)) * LENS_R, q = r * this.table[i * 4]; if (q <= p) { this.rTop = ((i - 1) / (LENS_N - 1)) * LENS_R; break } p = q }
    // ---- perspective, in lens-plane units
    const deg = Math.PI / 180, F = 1.55
    const av = clamp(num(T.vertical), -100, 100) / 100 * 28 * deg, ah = clamp(num(T.horizontal), -100, 100) / 100 * 28 * deg
    const cv = Math.cos(av), sv = Math.sin(av), ch = Math.cos(ah), sh = Math.sin(ah)
    // rotate the image plane about its horizontal / vertical axis and re-project; the centre keeps its size
    const Rv: M3 = [1, 0, 0, 0, cv, 0, 0, -sv / F, 1], Rh: M3 = [ch, 0, 0, 0, 1, 0, sh / F, 0, 1]
    const rot = clamp(num(T.rotate), -45, 45) * deg, asp = clamp(num(T.aspect), -100, 100) / 100, sc = clamp(num(T.scale, 100), 10, 400) / 100
    const sx = sc * 2 ** (-asp * 0.5), sy = sc * 2 ** (asp * 0.5), cr = Math.cos(rot), sr = Math.sin(rot)
    const A: M3 = [sx * cr, -sx * sr, 2 * hx * clamp(num(T.offsetX), -100, 100) / 100, sy * sr, sy * cr, -2 * hy * clamp(num(T.offsetY), -100, 100) / 100, 0, 0, 1]
    let M = mul3(A, mul3(Rh, Rv))
    // ---- quarter turns, flips; now in full-res px about the photo centre
    const turns = ((Math.round(num(O.turns)) % 4) + 4) % 4
    const Q: M3 = turns === 1 ? [0, -1, 0, 1, 0, 0, 0, 0, 1] : turns === 2 ? [-1, 0, 0, 0, -1, 0, 0, 0, 1] : turns === 3 ? [0, 1, 0, -1, 0, 0, 0, 0, 1] : [1, 0, 0, 0, 1, 0, 0, 0, 1]
    const fx = (O.flipH ? -1 : 1) * this.hd, fy = (O.flipV ? -1 : 1) * this.hd
    M = mul3([fx, 0, 0, 0, fy, 0, 0, 0, 1], mul3(Q, M))
    const PW = turns % 2 ? H : W, PH = turns % 2 ? W : H
    // ---- crop
    const c = ignoreCrop ? null : edit.crop
    if (c) {
      const w = clamp(num(c.w, 1), 0.002, 4), h = clamp(num(c.h, 1), 0.002, 4), th = clamp(num(c.angle), -180, 180) * deg, ct = Math.cos(th), st = Math.sin(th)
      this.outW = w * PW; this.outH = h * PH
      const tx = (num(c.cx, 0.5) - 0.5) * PW, ty = (num(c.cy, 0.5) - 0.5) * PH
      M = mul3([ct, -st, this.outW / 2 - ct * tx + st * ty, st, ct, this.outH / 2 - st * tx - ct * ty, 0, 0, 1], M)
    } else {
      this.outW = PW; this.outH = PH
      M = mul3([1, 0, PW / 2, 0, 1, PH / 2, 0, 0, 1], M)
    }
    this.toOut = M; this.fromOut = inv3(M)
  }

  size(): { width: number; height: number } { return { width: Math.max(1, Math.round(this.outW)), height: Math.max(1, Math.round(this.outH)) } }

  private tab(r: number, ch: number): number {
    const f = Math.min(r / LENS_R, 1) * (LENS_N - 1), i = Math.min(LENS_N - 2, Math.floor(f)), t = this.table
    return t[i * 4 + ch] + (t[i * 4 + 4 + ch] - t[i * 4 + ch]) * (f - i)
  }
  /** output full-res px -> source 0..1 (may fall outside) */
  outToSource(x: number, y: number): [number, number] | null {
    const m = this.fromOut, w = m[6] * x + m[7] * y + m[8]
    // behind the projection plane?
    if (!(w * (m[6] * this.outW / 2 + m[7] * this.outH / 2 + m[8]) > 0)) return null
    const px = (m[0] * x + m[1] * y + m[2]) / w, py = (m[3] * x + m[4] * y + m[5]) / w, f = this.tab(Math.hypot(px, py), 0)
    return [px * f * this.hd / this.W + 0.5, py * f * this.hd / this.H + 0.5]
  }
  /** source 0..1 -> output full-res px */
  sourceToOut(u: number, v: number): [number, number] | null {
    const sx = (u - 0.5) * this.W / this.hd, sy = (v - 0.5) * this.H / this.hd, rs = Math.hypot(sx, sy)
    let r = rs
    if (this.warps && rs > 1e-9) {
      // g(r) = r * f(r) is increasing up to rTop: bisect to float precision
      let a = 0, b = this.rTop < LENS_R ? this.rTop : Math.max(1.6, rs * 1.6)
      const top = b * this.tab(b, 0)
      if (rs > top) return null
      for (let i = 0; i < 48; i++) { const m = (a + b) / 2; if (m * this.tab(m, 0) < rs) a = m; else b = m }
      r = (a + b) / 2
    }
    const k = rs > 1e-9 ? r / rs : 1, x = sx * k, y = sy * k, m = this.toOut, w = m[6] * x + m[7] * y + m[8]
    if (!(w > 1e-6)) return null
    return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w]
  }
  /** pixel index inside a frame -> lens plane, for the shaders (column-major) */
  frameMatrix(f: Frame): Float32Array {
    const m = mul3(this.fromOut, [1 / f.s, 0, f.x0 / f.s, 0, 1 / f.s, f.y0 / f.s, 0, 0, 1])
    // keep the numbers near 1 for half-precision-minded drivers
    const k = 1 / Math.max(Math.abs(m[8]), 1e-9)
    return new Float32Array([m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]].map((x) => x * k))
  }
}

/** canvas position of the output's top-left corner. Whole zoom steps snap to device pixels so 100 % is pixel-exact. */
export function viewOrigin(g: Geometry, v: ViewState): [number, number] {
  let x = v.width / 2 - v.cx * g.outW * v.zoom, y = v.height / 2 - v.cy * g.outH * v.zoom
  if (v.zoom >= 1 && Math.abs(v.zoom - Math.round(v.zoom)) < 1e-6) { x = Math.round(x); y = Math.round(y) }
  return [x, y]
}
/** visible part of the photo on the canvas; null when nothing shows */
export function viewFrame(g: Geometry, v: ViewState): Frame | null {
  const [ix, iy] = viewOrigin(g, v), e = 1e-3
  const x0 = Math.max(0, Math.floor(ix + e)), y0 = Math.max(0, Math.floor(iy + e))
  const x1 = Math.min(v.width, Math.ceil(ix + g.outW * v.zoom - e)), y1 = Math.min(v.height, Math.ceil(iy + g.outH * v.zoom - e))
  if (x1 <= x0 || y1 <= y0) return null
  return { w: x1 - x0, h: y1 - y0, ox: x0, oy: y0, s: v.zoom, x0: x0 - ix, y0: y0 - iy }
}
