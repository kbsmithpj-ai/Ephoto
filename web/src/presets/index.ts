import type { CurvePoints, EditParams, GradeWheel } from '../types/edits'
import { defaultEdit } from '../types/edits'
import type { Preset } from '../types/models'
/** built-in presets, and preset groups in display order */
export { BUILTIN_PRESETS, PRESET_GROUPS } from './builtin'

/** slider limits by key; anything not listed is -100..100 */
const LIMIT: Record<string, [number, number]> = {
  'basic.exposure': [-5, 5], 'look.amount': [0, 200], 'detail.sharpen.amount': [0, 150], 'detail.sharpen.radius': [0.5, 3],
  'lens.distortion': [0, 200], 'lens.vignetting': [0, 200], 'transform.scale': [50, 150], 'transform.rotate': [-10, 10], 'wb.temp': [2000, 50000], 'wb.tint': [-150, 150],
}
const ZERO_UP = /^(detail\.sharpen\.(detail|masking)|detail\.noise\..*|lens\.defringe|effects\.(grain\..*|halation|bloom|fade|vignette\.(midpoint|feather))|grade\.blending)$/
const clampAt = (path: string, v: number): number => {
  const [lo, hi] = LIMIT[path] ?? (ZERO_UP.test(path) ? [0, 100] : [-100, 100])
  return Math.min(hi, Math.max(lo, v))
}
const tidy = (v: number): number => Math.round(v * 1000) / 1000 || 0

/** a = 0 keeps the photo's value, 1 is the preset's, 2 doubles the preset's distance from neutral */
const mix = (cur: number, to: number, neutral: number, a: number): number => (a <= 1 ? cur + (to - cur) * a : to + (to - neutral) * (a - 1))

/** monotone cubic through the points, held flat outside them (same shape the tone curve draws) */
export function curveAt(p: CurvePoints, x: number): number {
  const n = p.length
  if (x <= p[0][0]) return p[0][1]
  if (x >= p[n - 1][0]) return p[n - 1][1]
  let i = 0
  while (x > p[i + 1][0]) i++
  const d = (k: number) => (p[k + 1][1] - p[k][1]) / Math.max(1e-6, p[k + 1][0] - p[k][0])
  const tan = (k: number) => {
    if (k === 0) return d(0)
    if (k === n - 1) return d(n - 2)
    const a = d(k - 1), b = d(k)
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b)
  }
  const h = p[i + 1][0] - p[i][0], t = (x - p[i][0]) / Math.max(1e-6, h), t2 = t * t, t3 = t2 * t
  return (2 * t3 - 3 * t2 + 1) * p[i][1] + (t3 - 2 * t2 + t) * h * tan(i) + (-2 * t3 + 3 * t2) * p[i + 1][1] + (t3 - t2) * h * tan(i + 1)
}
function mixCurve(cur: CurvePoints, to: CurvePoints, a: number): CurvePoints {
  const plain = (c: CurvePoints) => c.length === 2 && c[0][0] === 0 && c[0][1] === 0 && c[1][0] === 1 && c[1][1] === 1
  if (a === 1) return structuredClone(to)
  const xs = [...new Set([...to.map((p) => p[0]), ...(a < 1 && !plain(cur) ? cur.map((p) => p[0]) : [])])].sort((x, y) => x - y)
  return xs.map((x) => [x, tidy(Math.min(1, Math.max(0, mix(plain(cur) ? x : curveAt(cur, x), curveAt(to, x), x, a))))])
}
/** hue is an angle, so tints blend as vectors: half of "blue" is a weaker blue, not a different hue */
function mixWheel(cur: GradeWheel, to: Partial<GradeWheel>, a: number): GradeWheel {
  const t = { ...cur, ...to }, rad = Math.PI / 180
  const x = mix(cur.sat * Math.cos(cur.hue * rad), t.sat * Math.cos(t.hue * rad), 0, a), y = mix(cur.sat * Math.sin(cur.hue * rad), t.sat * Math.sin(t.hue * rad), 0, a)
  const sat = Math.min(100, Math.hypot(x, y))
  return { hue: sat < 1e-6 ? t.hue : tidy(((Math.atan2(y, x) / rad) + 360) % 360), sat: tidy(sat), lum: tidy(clampAt('', mix(cur.lum, t.lum, 0, a))) }
}

/** whole sections that are choices rather than quantities */
const REPLACE = new Set(['crop', 'orient', 'heals', 'masks'])

/**
 * Apply a preset at 0..200 %. Only the fields the preset names change.
 * 0 leaves the photo as it is, 100 gives exactly the preset's values, in between blends the two,
 * above 100 pushes further from neutral. On an unedited photo this equals scaling the preset's deviation from default.
 * Choices (which look, on/off switches, white balance mode, crop, masks) switch as soon as amount > 0. Pure.
 */
export function applyPreset(edit: EditParams, p: Preset, amount = 100): EditParams {
  const a = Math.min(200, Math.max(0, Number.isFinite(amount) ? amount : 100)) / 100
  if (a === 0) return edit
  const neutral = defaultEdit()
  const walk = (cur: any, to: any, def: any, path: string): any => {
    if (to === undefined) return cur
    if (typeof to === 'number') return typeof cur === 'number' ? tidy(clampAt(path, mix(cur, to, typeof def === 'number' ? def : 0, a))) : to
    if (to === null || typeof to !== 'object') return to
    if (Array.isArray(to)) return path.startsWith('curve.') && Array.isArray(cur) ? mixCurve(cur as CurvePoints, to as CurvePoints, a) : structuredClone(to)
    if (/^grade\.(shadows|midtones|highlights|global)$/.test(path)) return mixWheel(cur, to, a)
    const out: any = { ...cur }
    for (const k of Object.keys(to)) out[k] = walk(cur?.[k], to[k], def?.[k], path ? `${path}.${k}` : k)
    return out
  }
  const out: any = { ...edit }
  for (const k of Object.keys(p.edit) as (keyof EditParams)[]) {
    const to: any = p.edit[k]
    if (k === 'v' || to === undefined) continue
    if (k === 'look') {
      const id = to.id ?? edit.look.id, full = to.amount ?? 100
      // same look: move its strength; different look: fade it in from Standard
      out.look = { id, amount: tidy(clampAt('look.amount', id === edit.look.id ? (a <= 1 ? mix(edit.look.amount, full, 0, a) : full * a) : full * a)) }
    } else if (k === 'wb') {
      // the stored temp / tint mean nothing unless the photo is already on custom white balance
      out.wb = to.mode === 'custom' && edit.wb.mode === 'custom' ? walk(edit.wb, to, neutral.wb, 'wb') : { ...edit.wb, ...to }
    } else if (REPLACE.has(k)) out[k] = structuredClone(to)
    else out[k] = walk(edit[k], to, neutral[k], k)
  }
  return out
}
