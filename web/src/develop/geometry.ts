/** Pure geometry for the canvas view and the crop tool. */
import type { CropRect, EditParams } from '../types/edits'

export type Pt = [number, number]
export interface Size { w: number; h: number }

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
export const rot = (x: number, y: number, deg: number): Pt => {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a)
  return [x * c - y * s, x * s + y * c]
}

// ---------------------------------------------------------------- view
export const fitZoom = (out: Size, stage: { w: number; h: number; dpr: number }, pad = 24) =>
  Math.min(((stage.w - pad * 2) * stage.dpr) / out.w, ((stage.h - pad * 2) * stage.dpr) / out.h)
export const fillZoom = (out: Size, stage: { w: number; h: number; dpr: number }) => Math.max((stage.w * stage.dpr) / out.w, (stage.h * stage.dpr) / out.h)

/** Keep the photo on screen: centred when smaller than the stage, otherwise no gap at the edges. */
export function clampCentre(cx: number, cy: number, zoom: number, out: Size, stage: { w: number; h: number; dpr: number }): Pt {
  const one = (c: number, px: number, view: number) => { const half = view / 2 / (px * zoom); return half >= 0.5 ? 0.5 : clamp(c, half, 1 - half) }
  return [one(cx, out.w, stage.w * stage.dpr), one(cy, out.h, stage.h * stage.dpr)]
}

// ---------------------------------------------------------------- crop
/** Working crop: same meaning as CropRect but always complete. Centre + size are fractions of the photo. */
export interface Crop { cx: number; cy: number; w: number; h: number; angle: number; aspect: number | null }
export const fullCrop = (): Crop => ({ cx: 0.5, cy: 0.5, w: 1, h: 1, angle: 0, aspect: null })
export const isFull = (c: Crop) => Math.abs(c.angle) < 1e-3 && c.w > 0.9995 && c.h > 0.9995
export const toCrop = (c: CropRect | null): Crop => (c ? { ...c } : fullCrop())
export const fromCrop = (c: Crop): CropRect | null => (isFull(c) ? null : { ...c, angle: Number(c.angle.toFixed(2)) })

/** Corners of the crop in photo pixels, relative to the photo's top left. The frame is upright on screen; content turns by +angle, so in photo space the frame is turned by -angle. */
export function corners(c: Crop, p: Size): Pt[] {
  const hw = (c.w * p.w) / 2, hh = (c.h * p.h) / 2
  return ([[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]] as Pt[]).map(([x, y]) => { const r = rot(x, y, -c.angle); return [r[0] + c.cx * p.w, r[1] + c.cy * p.h] })
}
const EPS = 0.5
const inside = (c: Crop, p: Size, valid?: Valid) => {
  const k = corners(c, p)
  if (!k.every(([x, y]) => x >= -EPS && y >= -EPS && x <= p.w + EPS && y <= p.h + EPS)) return false
  if (!valid) return true
  // corners and edge midpoints must also show real photo after lens and perspective corrections
  for (let i = 0; i < 4; i++) { const a = k[i], b = k[(i + 1) % 4]; if (!valid(a[0] / p.w, a[1] / p.h) || !valid((a[0] + b[0]) / 2 / p.w, (a[1] + b[1]) / 2 / p.h)) return false }
  return true
}
/** Is there photo at this photo-space point? */
export type Valid = (x: number, y: number) => boolean

/** Shrink around the centre (centre nudged in first) until the crop holds only photo. */
export function constrain(c: Crop, p: Size, valid?: Valid): Crop {
  if (inside(c, p, valid)) return c
  // 1. try moving the centre inward with the size kept
  const k = corners({ ...c, cx: 0, cy: 0 }, p), hx = Math.max(...k.map((q) => Math.abs(q[0]))) / p.w, hy = Math.max(...k.map((q) => Math.abs(q[1]))) / p.h
  if (hx <= 0.5 && hy <= 0.5) { const m = { ...c, cx: clamp(c.cx, hx, 1 - hx), cy: clamp(c.cy, hy, 1 - hy) }; if (inside(m, p, valid)) return m }
  // 2. scale down about a centre that is itself inside
  const base = { ...c, cx: clamp(c.cx, 0.02, 0.98), cy: clamp(c.cy, 0.02, 0.98) }
  let lo = 0, hi = 1
  for (let i = 0; i < 22; i++) { const m = (lo + hi) / 2; inside({ ...base, w: c.w * m, h: c.h * m }, p, valid) ? (lo = m) : (hi = m) }
  return { ...base, w: Math.max(0.01, c.w * lo), h: Math.max(0.01, c.h * lo) }
}

/** Largest crop with this angle and aspect (w/h in pixels) centred on the photo. */
export function largest(angle: number, aspect: number, p: Size, valid?: Valid, cx = 0.5, cy = 0.5): Crop {
  const big = Math.hypot(p.w, p.h)
  const w = aspect >= 1 ? big : big * aspect, h = aspect >= 1 ? big / aspect : big
  let lo = 0, hi = 1
  const mk = (m: number): Crop => ({ cx, cy, w: (w * m) / p.w, h: (h * m) / p.h, angle, aspect })
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; inside(mk(m), p, valid) ? (lo = m) : (hi = m) }
  return mk(lo)
}
export const cropAspect = (c: Crop, p: Size) => (c.w * p.w) / (c.h * p.h)

/** New angle, keeping as much picture as possible: grows back towards the size the user chose as the angle returns to 0. */
export function withAngle(c: Crop, angle: number, p: Size, wanted: Size, valid?: Valid): Crop {
  return constrain({ ...c, w: wanted.w / p.w, h: wanted.h / p.h, angle }, p, valid)
}

export type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
/**
 * Drag a handle by (dx, dy) photo pixels measured along the frame's own axes.
 * The opposite side stays put; alt keeps the centre instead. A locked aspect is honoured.
 */
export function dragHandle(start: Crop, h: Handle, dx: number, dy: number, p: Size, fromCentre: boolean, valid?: Valid): Crop {
  const W = start.w * p.w, H = start.h * p.h, min = Math.max(24, Math.min(p.w, p.h) * 0.02), k = fromCentre ? 2 : 1
  const sx = h.includes('e') ? 1 : h.includes('w') ? -1 : 0, sy = h.includes('s') ? 1 : h.includes('n') ? -1 : 0
  const a = start.aspect
  const at = (t: number): Crop => {
    let w = Math.max(min, W + sx * dx * k * t), hh = Math.max(min, H + sy * dy * k * t)
    if (a) {
      if (sx && sy) { const byW = Math.abs(w - W) * H > Math.abs(hh - H) * W; byW ? (hh = w / a) : (w = hh * a) }
      else if (sx) hh = w / a
      else w = hh * a
    }
    // the centre moves half of the growth towards the dragged side
    const [ox, oy] = fromCentre ? [0, 0] : rot((sx * (w - W)) / 2, (sy * (hh - H)) / 2, -start.angle)
    return { ...start, w: w / p.w, h: hh / p.h, cx: start.cx + ox / p.w, cy: start.cy + oy / p.h }
  }
  if (inside(at(1), p, valid)) return at(1)
  // slide along the free axis when only one direction is blocked
  if (!a && sx && sy) {
    const x = dragHandle(start, h.replace(/[ns]/, '') as Handle, dx, 0, p, fromCentre, valid)
    return dragHandle(x, h.replace(/[ew]/, '') as Handle, 0, dy, p, fromCentre, valid)
  }
  let lo = 0, hi = 1
  for (let i = 0; i < 18; i++) { const m = (lo + hi) / 2; inside(at(m), p, valid) ? (lo = m) : (hi = m) }
  return at(lo)
}

/** Move by photo pixels along the frame axes, sliding along the photo edges. */
export function moveCrop(c: Crop, dx: number, dy: number, p: Size, valid?: Valid): Crop {
  const [px, py] = rot(dx, dy, -c.angle)
  const step = (s: Crop, ax: number, ay: number) => {
    const at = (t: number) => ({ ...s, cx: s.cx + (ax * t) / p.w, cy: s.cy + (ay * t) / p.h })
    if (inside(at(1), p, valid)) return at(1)
    let lo = 0, hi = 1
    for (let i = 0; i < 16; i++) { const m = (lo + hi) / 2; inside(at(m), p, valid) ? (lo = m) : (hi = m) }
    return at(lo)
  }
  return step(step(c, px, 0), 0, py)
}

/** Lock to an aspect, keeping roughly the current area and centre. */
export function withAspect(c: Crop, aspect: number | null, p: Size, valid?: Valid): Crop {
  if (aspect === null) return { ...c, aspect: null }
  if (c.w > 0.995 && c.h > 0.995) return largest(c.angle, aspect, p, valid)
  const area = c.w * p.w * c.h * p.h, h = Math.sqrt(area / aspect)
  return constrain({ ...c, w: (h * aspect) / p.w, h: h / p.h, aspect }, p, valid)
}

// ---------------------------------------------------------------- turns and flips
/** Rotate the finished picture by a quarter turn. turns are applied before flips, so a mirrored photo turns the other way underneath. */
export function rotateEdit(e: EditParams, dir: 1 | -1): Pick<EditParams, 'orient' | 'crop'> {
  const o = e.orient, mirrored = o.flipH !== o.flipV
  const turns = ((o.turns + (mirrored ? -dir : dir) + 4) % 4) as 0 | 1 | 2 | 3
  return { orient: { ...o, turns }, crop: e.crop ? rotateCrop(e.crop, dir) : null }
}
export const rotateCrop = <T extends Crop>(c: T, dir: 1 | -1): T =>
  ({ ...c, cx: dir === 1 ? 1 - c.cy : c.cy, cy: dir === 1 ? c.cx : 1 - c.cx, w: c.h, h: c.w, aspect: c.aspect ? 1 / c.aspect : null })
export const flipCrop = <T extends Crop>(c: T, axis: 'h' | 'v'): T => ({ ...c, cx: axis === 'h' ? 1 - c.cx : c.cx, cy: axis === 'v' ? 1 - c.cy : c.cy, angle: -c.angle })
export function flipEdit(e: EditParams, axis: 'h' | 'v'): Pick<EditParams, 'orient' | 'crop'> {
  const o = { ...e.orient }
  axis === 'h' ? (o.flipH = !o.flipH) : (o.flipV = !o.flipV)
  return { orient: o, crop: e.crop ? flipCrop(e.crop, axis) : null }
}

/** Shortest distance from a point to a polyline. */
export function distToLine(x: number, y: number, pts: Pt[]): number {
  let d = Infinity
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[Math.min(i + 1, pts.length - 1)]
    const l = (bx - ax) ** 2 + (by - ay) ** 2, t = l ? clamp(((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l, 0, 1) : 0
    d = Math.min(d, Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay)))
  }
  return d
}
