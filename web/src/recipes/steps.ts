/** Pure building blocks for recipes: what each step does to one edit. No network, no stores. */
import { clamp } from '../engine/math'
import { applyPreset } from '../presets'
import type { CropRect, EditParams, HealOp, SectionKey } from '../types/edits'
import { copySections, defaultEdit, mergeEdit, uid } from '../types/edits'
import type { AnalyzeResult, BlemishCandidate, Photo, PhotoInfo, Preset, RecipeStep } from '../types/models'

const tidy = (v: number, d = 100) => Math.round(v * d) / d || 0

/** 'fresh' recipes start over but never lose framing or retouching. Rotation and perspective stay too: the crop is drawn on top of them. */
export const freshBase = (e: EditParams): EditParams => copySections(defaultEdit(), e, ['crop', 'heals', 'masks', 'orient', 'transform'])

export function applySettings(e: EditParams, s: Extract<RecipeStep, { type: 'settings' }>, photo?: PhotoSize): EditParams {
  const pick: any = {}
  for (const k of s.sections) if (s.edit[k] !== undefined) pick[k] = s.edit[k]
  const out = mergeEdit(e, pick)
  if (pick.crop && out.crop && s.size && photo) out.crop = fitCrop(out.crop, turnedSize(s.size, mergeEdit(defaultEdit(), s.edit)), turnedSize(photo, out))
  return out
}

/** the white balance that does to a photo shot at `to` what `set` did to one shot at `from`. Even steps of warmth are even in mireds, not kelvins. */
export function shiftWb(set: Wb, from: Wb, to: Wb): Wb {
  const mired = 1e6 / to.temp + 1e6 / set.temp - 1e6 / from.temp
  return { temp: Math.round(clamp(1e6 / Math.max(mired, 20), 2000, 50000)), tint: Math.round(clamp(to.tint + set.tint - from.tint, -150, 150)) }
}
type Wb = PhotoInfo['asShot']

/** settings that were just applied, adapted to this photo (see SettingsFit) */
async function fitSettings(e: EditParams, s: Extract<RecipeStep, { type: 'settings' }>, photo: Partial<Photo> | undefined, by: Pick<StepTools, 'info' | 'analyze'>): Promise<EditParams> {
  const { fit } = s, has = (k: SectionKey) => s.sections.includes(k) && s.edit[k] !== undefined, out = { ...e }
  if (!fit) return e
  if (fit.film && has('look') && e.look.id === 'auto' && photo?.filmSimulation !== fit.film) out.look = { ...e.look, id: fit.film }
  if (fit.wb && has('wb') && e.wb.mode !== 'asShot') { const i = await by.info(); out.wb = { mode: e.wb.mode, ...(e.wb.mode === 'custom' ? shiftWb(e.wb, fit.wb, i.asShot) : { temp: Math.round(i.autoWb.temp), tint: Math.round(i.autoWb.tint) }) } }
  if (fit.ev !== undefined && has('basic')) { const d = clamp(fit.ev - (await by.analyze()).medianEv, -MATCH_LIMIT, MATCH_LIMIT); if (Number.isFinite(d)) out.basic = { ...e.basic, exposure: tidy(clamp(e.basic.exposure + d, -5, 5)) } }
  return out
}

/** Move the Light sliders toward the automatic values. On an unedited photo strength 50 is half the correction. */
export function applyAutoTone(e: EditParams, tone: AnalyzeResult['tone'], strength: number): EditParams {
  const a = clamp(strength, 0, 100) / 100, basic: any = { ...e.basic }
  for (const [k, v] of Object.entries(tone)) if (typeof v === 'number' && Number.isFinite(v) && k in basic) {
    const lim = k === 'exposure' ? 5 : 100
    basic[k] = tidy(clamp(basic[k] + (v - basic[k]) * a, -lim, lim))
  }
  return { ...e, basic }
}

export const median = (v: number[]): number => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
export const MATCH_LIMIT = 1.5
/** Exposure change for each photo so its middle brightness meets the group's. Input: median brightness (EV) including the edit so far. */
export function matchDeltas(ev: number[]): number[] {
  const ok = ev.filter(Number.isFinite)
  if (ok.length < 2) return ev.map(() => 0)
  const target = median(ok)
  return ev.map((v) => (Number.isFinite(v) ? tidy(clamp(target - v, -MATCH_LIMIT, MATCH_LIMIT)) : 0))
}

// ---- crop. Everything is computed in pixels of the photo after quarter turns.
export interface Size { w: number; h: number }
export type PhotoSize = Pick<Photo, 'width' | 'height'>
export const turnedSize = (p: PhotoSize, e: EditParams): Size => (e.orient.turns % 2 ? { w: p.height, h: p.width } : { w: p.width, h: p.height })

/** Shrink a crop about its own centre until its rotated corners are all on the photo. */
export function insidePhoto(c: CropRect, p: Size): CropRect {
  const t = (Math.abs(c.angle) * Math.PI) / 180, cos = Math.cos(t), sin = Math.sin(t)
  const cx = clamp(c.cx, 0.02, 0.98), cy = clamp(c.cy, 0.02, 0.98), hw = (c.w * p.w) / 2, hh = (c.h * p.h) / 2
  const roomX = Math.min(cx, 1 - cx) * p.w, roomY = Math.min(cy, 1 - cy) * p.h
  const k = Math.min(1, roomX / (hw * cos + hh * sin), roomY / (hw * sin + hh * cos))
  return { ...c, cx, cy, w: c.w * k, h: c.h * k }
}
/** Carry a crop to a photo of another shape. Same shape: unchanged. Otherwise it keeps its ratio and how much of the photo it takes; a crop
 *  that runs the way its photo does (a wide crop of a wide photo) turns with an upright photo, one that runs across (4:5 of a wide photo) stays as it is. */
export function fitCrop(c: CropRect, from: Size, to: Size): CropRect {
  const a0 = from.w / from.h, a1 = to.w / to.h
  if (![a0, a1].every((v) => v > 0 && Number.isFinite(v)) || Math.abs(a0 / a1 - 1) < 0.01) return c
  const largest = (a: number, p: Size) => (a > p.w / p.h ? { w: 1, h: p.w / a / p.h } : { w: (p.h * a) / p.w, h: 1 })
  const a = (c.w * from.w) / (c.h * from.h), turn = a0 > 1 !== a1 > 1 && a > 1 === a0 > 1 && Math.abs(a - 1) > 0.01, b = turn ? 1 / a : a
  const k = c.w / largest(a, from).w, n = largest(b, to)
  return insidePhoto({ ...c, w: n.w * k, h: n.h * k, aspect: c.aspect === null ? null : b }, to)
}
/** copySections for photos that may differ in shape */
export function copyTo(dst: EditParams, src: EditParams, keys: SectionKey[], from?: PhotoSize, to?: PhotoSize): EditParams {
  const out = copySections(dst, src, keys)
  if (keys.includes('crop') && out.crop && from && to) out.crop = fitCrop(out.crop, turnedSize(from, src), turnedSize(to, out))
  return out
}
const FULL: CropRect = { cx: 0.5, cy: 0.5, w: 1, h: 1, angle: 0, aspect: null }

/** The tilt is measured on the photo as shot; a mirrored one leans the other way. */
export const levelAngle = (angle: number, e: EditParams): number => (e.orient.flipH !== e.orient.flipV ? -angle : angle)
export const STRAIGHTEN_CONFIDENCE = 0.5
/** Level the horizon when the measurement is trustworthy. A photo someone already straightened is left alone. */
export function straighten(e: EditParams, s: AnalyzeResult['straighten'], p: Size): EditParams {
  if (!(s.confidence >= STRAIGHTEN_CONFIDENCE) || Math.abs(s.angle) < 0.15 || Math.abs(s.angle) > 15 || (e.crop && Math.abs(e.crop.angle) > 0.01)) return e
  return { ...e, crop: insidePhoto({ ...(e.crop ?? FULL), angle: tidy(levelAngle(s.angle, e)) }, p) }
}
/** Centred crop to a ratio. Upright photos get the ratio turned on its side; an existing crop is only ever tightened. */
export function cropTo(e: EditParams, ratio: number, p: Size): EditParams {
  if (!(ratio > 0)) return e
  const c = e.crop ?? FULL, w = c.w * p.w, h = c.h * p.h
  const aspect = h > w ? Math.min(ratio, 1 / ratio) : Math.max(ratio, 1 / ratio)
  const nw = Math.min(w, h * aspect), nh = nw / aspect
  return { ...e, crop: insidePhoto({ ...c, w: nw / p.w, h: nh / p.h, aspect }, p) }
}

/** what steps may need to know, asked for only when they do */
export interface StepTools { size(): PhotoSize; preset(id: string): Preset | undefined; analyze(): Promise<AnalyzeResult>; info(): Promise<Pick<PhotoInfo, 'asShot' | 'autoWb'>> }
/** What a step makes of an edit. Steps that do something else (heal, rate, export) leave it as it is. */
export async function applyStep(e: EditParams, s: RecipeStep, photo: PhotoSize & Partial<Photo> | undefined, by: StepTools): Promise<EditParams> {
  switch (s.type) {
    case 'preset': { const p = by.preset(s.presetId); return p ? applyPreset(e, p, s.amount) : e }
    case 'settings': return fitSettings(applySettings(e, s, photo), s, photo, by)
    case 'autoTone': return applyAutoTone(e, (await by.analyze()).tone, s.strength)
    case 'autoWb': { const { wb } = await by.analyze(); return { ...e, wb: { mode: 'auto', temp: Math.round(wb.temp), tint: Math.round(wb.tint) } } }
    case 'autoStraighten': return straighten(e, (await by.analyze()).straighten, turnedSize(by.size(), e))
    case 'crop': return cropTo(e, s.aspect, turnedSize(by.size(), e))
    default: return e
  }
}

/** Turn detected spots into heals, skipping any already covered by an existing heal. */
export function addSpots(e: EditParams, spots: BlemishCandidate[], photo: PhotoSize): EditParams {
  const L = Math.max(photo.width, photo.height), sx = photo.width / L, sy = photo.height / L
  const dist = (ax: number, ay: number, bx: number, by: number) => Math.hypot((ax - bx) * sx, (ay - by) * sy)
  const covered = (x: number, y: number, r: number, h: HealOp): boolean => {
    const s = h.shape
    // a spot is a stroke of one point
    const pts = s.type === 'spot' ? [[s.x, s.y]] : s.pts
    return pts.some(([px, py], i) => {
      const [qx, qy] = pts[i - 1] ?? [px, py], dx = (px - qx) * sx, dy = (py - qy) * sy, n = dx * dx + dy * dy
      const t = n ? clamp((((x - qx) * sx) * dx + ((y - qy) * sy) * dy) / n, 0, 1) : 0
      return dist(x, y, qx + (px - qx) * t, qy + (py - qy) * t) < Math.max(s.r, r)
    })
  }
  const heals = [...e.heals]
  for (const s of [...spots].sort((a, b) => b.score - a.score)) {
    if (![s.x, s.y, s.r].every(Number.isFinite) || heals.some((h) => covered(s.x, s.y, s.r, h))) continue
    heals.push({ id: uid(), mode: 'heal', shape: { type: 'spot', x: s.x, y: s.y, r: s.r * 1.15 }, source: null, feather: 0.35, opacity: 1, seed: 0, origin: 'auto', enabled: true })
  }
  return heals.length === e.heals.length ? e : { ...e, heals }
}
