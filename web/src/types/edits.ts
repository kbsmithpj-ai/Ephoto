/**
 * THE EDIT MODEL (schema v1). Every module depends on this file.
 * An edit is plain JSON, non-destructive, stored per photo in the catalog.
 *
 * COORDINATES
 *  - "source space": the full decoded image, EXIF orientation already applied by the
 *    server, before lens correction. Normalised 0..1, x right, y down.
 *    Heals and all mask geometry live here, so they never move when the crop changes.
 *  - "photo space": after lens correction -> perspective transform -> quarter turns/flips.
 *    Normalised 0..1. The crop rectangle lives here.
 *  - radii / brush sizes are fractions of the LONG EDGE of the source image.
 *
 * SLIDERS follow Lightroom conventions: -100..100 (0 = neutral) or 0..100 unless noted.
 */
export const EDIT_VERSION = 1 as const

export type HslChannel = 'red' | 'orange' | 'yellow' | 'green' | 'aqua' | 'blue' | 'purple' | 'magenta'
export const HSL_CHANNELS: HslChannel[] = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta']

/** [x,y] control points, 0..1, sorted by x, at least 2 points */
export type CurvePoints = [number, number][]

export interface GradeWheel { hue: number /*0..360*/; sat: number /*0..100*/; lum: number /*-100..100*/ }

export interface CropRect {
  /** centre + size in photo space (0..1 of photo width / height) */
  cx: number; cy: number; w: number; h: number
  /** straighten angle in degrees, -45..45, positive = image content rotates clockwise */
  angle: number
  /** locked output aspect (w/h) or null for free */
  aspect: number | null
}

/** Adjustments available inside a mask. ADDED to the global value at mask weight. */
export interface LocalAdjust {
  exposure: number /* EV -4..4 */
  contrast: number; highlights: number; shadows: number; whites: number; blacks: number
  temp: number /* -100..100 relative */; tint: number
  texture: number; clarity: number; dehaze: number
  saturation: number; hue: number /* -180..180 deg */
  sharpness: number; noise: number
  /** colour overlay tint */
  colorHue: number /*0..360*/; colorSat: number /*0..100*/
}
export const LOCAL_ZERO: LocalAdjust = {
  exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temp: 0, tint: 0,
  texture: 0, clarity: 0, dehaze: 0, saturation: 0, hue: 0, sharpness: 0, noise: 0, colorHue: 0, colorSat: 0,
}

export interface BrushStroke {
  /** flat [x0,y0,p0, x1,y1,p1, ...] source space + pressure 0..1 */
  pts: number[]
  r: number        // radius, fraction of long edge
  feather: number  // 0..1
  flow: number     // 0..1
  erase: boolean
}

export type MaskShape =
  | { type: 'brush'; strokes: BrushStroke[] }
  /** weight is 1 on the (x0,y0) side, falling to 0 at (x1,y1) */
  | { type: 'linear'; x0: number; y0: number; x1: number; y1: number }
  /** ellipse: rx, ry are fractions of long edge; angle deg; feather 0..1; weight 1 inside */
  | { type: 'radial'; cx: number; cy: number; rx: number; ry: number; angle: number; feather: number }
  /** perceptual luminance range 0..1 with soft falloff on each side */
  | { type: 'luminance'; lo: number; hi: number; feather: number }
  /** colour similarity to sampled linear Rec.2020 colour(s) */
  | { type: 'color'; samples: [number, number, number][]; tolerance: number /*0..1*/ }
  /** server-generated alpha mask, resolved by api.aiMask(photoId, kind) */
  | { type: 'ai'; kind: AiMaskKind; point?: [number, number] }

export type AiMaskKind = 'subject' | 'background' | 'sky' | 'skin' | 'face' | 'object'

export interface MaskComponent { id: string; op: 'add' | 'subtract' | 'intersect'; invert: boolean; shape: MaskShape }

export interface Mask {
  id: string; name: string; enabled: boolean; invert: boolean
  /** 0..200 (%), scales the adjustments */
  amount: number
  components: MaskComponent[]
  adjust: LocalAdjust
}

export interface HealOp {
  id: string
  /** heal = texture from source, tone blended to surroundings. clone = straight copy. fill = content-aware (no source) */
  mode: 'heal' | 'clone' | 'fill'
  shape: { type: 'spot'; x: number; y: number; r: number } | { type: 'stroke'; pts: [number, number][]; r: number }
  /** offset from target to source in source space; null = let server choose (server returns it, client stores it) */
  source: { dx: number; dy: number } | null
  feather: number; opacity: number // 0..1
  seed: number // bump to re-roll an automatic choice
  origin: 'manual' | 'auto'
  enabled: boolean
}

export interface EditParams {
  v: typeof EDIT_VERSION
  /** base rendering look. id 'auto' = use the film simulation recorded in the RAF */
  look: { id: string; amount: number /*0..200, 100 = as designed*/ }
  wb: { mode: 'asShot' | 'auto' | 'custom'; temp: number /*K 2000..50000*/; tint: number /*-150..150*/ }
  basic: {
    exposure: number /*EV -5..5*/; contrast: number; highlights: number; shadows: number; whites: number; blacks: number
    texture: number; clarity: number; dehaze: number; vibrance: number; saturation: number
  }
  curve: {
    /** parametric region sliders -100..100 */
    parametric: { shadows: number; darks: number; lights: number; highlights: number }
    rgb: CurvePoints; r: CurvePoints; g: CurvePoints; b: CurvePoints
  }
  hsl: { hue: Record<HslChannel, number>; sat: Record<HslChannel, number>; lum: Record<HslChannel, number> }
  /** treatment 'bw' converts through the mixer weights (-100..100 per channel) */
  bw: { enabled: boolean; mix: Record<HslChannel, number> }
  grade: { shadows: GradeWheel; midtones: GradeWheel; highlights: GradeWheel; global: GradeWheel; blending: number /*0..100*/; balance: number }
  detail: {
    sharpen: { amount: number /*0..150*/; radius: number /*0.5..3 full-res px*/; detail: number; masking: number }
    noise: { luminance: number; lumDetail: number; color: number; colorDetail: number }
  }
  lens: { profile: boolean /* Fuji embedded corrections */; distortion: number /*0..200 % of profile*/; vignetting: number /*0..200*/; ca: boolean
    defringe: number /*0..100*/; manualDistortion: number /*-100..100*/; manualVignette: number /*-100..100*/ }
  transform: { vertical: number; horizontal: number; rotate: number /*deg -10..10*/; aspect: number; scale: number /*50..150, 100=neutral*/; offsetX: number; offsetY: number }
  orient: { turns: 0 | 1 | 2 | 3 /* clockwise quarter turns */; flipH: boolean; flipV: boolean }
  crop: CropRect | null
  effects: {
    vignette: { amount: number; midpoint: number /*0..100, 50*/; roundness: number; feather: number /*0..100, 50*/; highlights: number }
    grain: { amount: number /*0..100*/; size: number /*0..100, 25*/; roughness: number /*0..100, 50*/ }
    /** halation / bloom glow around highlights, 0..100 */
    halation: number; bloom: number
    /** lifted blacks, 0..100 */
    fade: number
  }
  calibration: { shadowTint: number; redHue: number; redSat: number; greenHue: number; greenSat: number; blueHue: number; blueSat: number }
  heals: HealOp[]
  masks: Mask[]
}

const chan = (): Record<HslChannel, number> => ({ red: 0, orange: 0, yellow: 0, green: 0, aqua: 0, blue: 0, purple: 0, magenta: 0 })
const wheel = (): GradeWheel => ({ hue: 0, sat: 0, lum: 0 })
export const linearCurve = (): CurvePoints => [[0, 0], [1, 1]]

/** Neutral edit. Returns a fresh object every call. */
export function defaultEdit(): EditParams {
  return {
    v: EDIT_VERSION,
    look: { id: 'auto', amount: 100 },
    wb: { mode: 'asShot', temp: 5500, tint: 0 },
    basic: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, texture: 0, clarity: 0, dehaze: 0, vibrance: 0, saturation: 0 },
    curve: { parametric: { shadows: 0, darks: 0, lights: 0, highlights: 0 }, rgb: linearCurve(), r: linearCurve(), g: linearCurve(), b: linearCurve() },
    hsl: { hue: chan(), sat: chan(), lum: chan() },
    bw: { enabled: false, mix: chan() },
    grade: { shadows: wheel(), midtones: wheel(), highlights: wheel(), global: wheel(), blending: 50, balance: 0 },
    detail: { sharpen: { amount: 40, radius: 1, detail: 25, masking: 0 }, noise: { luminance: 0, lumDetail: 50, color: 25, colorDetail: 50 } },
    lens: { profile: true, distortion: 100, vignetting: 100, ca: true, defringe: 0, manualDistortion: 0, manualVignette: 0 },
    transform: { vertical: 0, horizontal: 0, rotate: 0, aspect: 0, scale: 100, offsetX: 0, offsetY: 0 },
    orient: { turns: 0, flipH: false, flipV: false },
    crop: null,
    effects: { vignette: { amount: 0, midpoint: 50, roundness: 0, feather: 50, highlights: 0 }, grain: { amount: 0, size: 25, roughness: 50 }, halation: 0, bloom: 0, fade: 0 },
    calibration: { shadowTint: 0, redHue: 0, redSat: 0, greenHue: 0, greenSat: 0, blueHue: 0, blueSat: 0 },
    heals: [],
    masks: [],
  }
}

/** Sections that can be copied / synced / stored in presets independently. */
export type SectionKey = Exclude<keyof EditParams, 'v'>
export const SECTIONS: { key: SectionKey; label: string; /** copied by default */ on: boolean }[] = [
  { key: 'look', label: 'Film look', on: true },
  { key: 'wb', label: 'White balance', on: true },
  { key: 'basic', label: 'Light & presence', on: true },
  { key: 'curve', label: 'Tone curve', on: true },
  { key: 'hsl', label: 'Color mixer', on: true },
  { key: 'bw', label: 'Black & white', on: true },
  { key: 'grade', label: 'Color grading', on: true },
  { key: 'detail', label: 'Sharpening & noise', on: true },
  { key: 'lens', label: 'Lens corrections', on: true },
  { key: 'effects', label: 'Effects', on: true },
  { key: 'calibration', label: 'Calibration', on: true },
  { key: 'transform', label: 'Transform', on: false },
  { key: 'orient', label: 'Rotation & flips', on: false },
  { key: 'crop', label: 'Crop', on: false },
  { key: 'heals', label: 'Healing', on: false },
  { key: 'masks', label: 'Masks', on: false },
]

export type DeepPartial<T> = T extends (infer _U)[] ? T : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T

/** Deep merge of a partial edit over a base. Arrays and null replace wholesale. Pure. */
export function mergeEdit(base: EditParams, patch: DeepPartial<EditParams>): EditParams {
  const rec = (a: any, b: any): any => {
    if (b === undefined) return a
    if (b === null || typeof b !== 'object' || Array.isArray(b) || a === null || typeof a !== 'object' || Array.isArray(a)) return structuredClone(b)
    const out: any = { ...a }
    for (const k of Object.keys(b)) out[k] = rec(a[k], b[k])
    return out
  }
  return rec(base, patch)
}
/** Fill any missing fields (older / partial stored edits). */
export const normalizeEdit = (e: DeepPartial<EditParams> | null | undefined): EditParams => mergeEdit(defaultEdit(), (e ?? {}) as DeepPartial<EditParams>)
/** Copy the named sections from src onto dst. Pure. */
export function copySections(dst: EditParams, src: EditParams, keys: SectionKey[]): EditParams {
  const out: any = { ...dst }
  for (const k of keys) out[k] = structuredClone((src as any)[k])
  return out
}

export const uid = (): string => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)
