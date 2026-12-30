import type { DeepPartial, EditParams, HealSource, SectionKey } from './edits'

export type Flag = 'pick' | 'reject' | null
export type ColorLabel = 'red' | 'yellow' | 'green' | 'blue' | 'purple' | null

/** Compact record; the whole catalog is sent at start-up and filtered client-side. */
export interface Photo {
  id: string
  /** set for virtual copies: id of the master photo */
  masterId: string | null; copyName: string | null
  path: string; fileName: string; folder: string; ext: string /* lower-case, no dot */
  isRaw: boolean; missing: boolean
  /** oriented full-size pixel dimensions */
  width: number; height: number
  takenAt: string | null /* ISO local, no tz */; importedAt: string; importId: string
  camera: string | null; lens: string | null; iso: number | null; shutter: string | null /* "1/250" */
  aperture: number | null; focal: number | null
  filmSimulation: string | null /* look id e.g. 'classic-chrome' */
  rating: number /*0..5*/; flag: Flag; label: ColorLabel
  keywords: string[]; title: string; caption: string; copyright: string
  /** true when a non-default edit is saved */
  edited: boolean
  /** bump = thumbnail changed; use as cache-buster */
  thumbRev: number
  /** rendered aspect after crop (w/h) */
  aspect: number
}

/** Everything the engine needs to render one photo. */
export interface PhotoInfo {
  id: string
  width: number; height: number // oriented full-res size
  /** EV added at the head of the pipeline so exposure 0 matches the camera JPEG brightness */
  baselineEv: number
  /** as-shot white balance estimate */
  asShot: { temp: number; tint: number }
  /** auto white balance suggestion */
  autoWb: { temp: number; tint: number }
  /** linear matrices, row-major 3x3. work = linear Rec.2020 D65. null for non-raw */
  camToWork: number[] | null
  /** XYZ(D65-adapted colour matrix) -> camera RGB, row-major; used to turn temp/tint into multipliers */
  xyzToCam: number[] | null
  /** as-shot camera multipliers, green normalised to 1 */
  asShotMul: [number, number, number] | null
  /** resolved film simulation look id, or 'standard' */
  filmSimulation: string
  dynamicRange: number | null // 100 | 200 | 400
  lens: LensProfile | null
  /** noise estimate, for scaling denoise: std-dev at mid grey in full-res linear */
  noise: number
  exif: Record<string, string | number | null>
}

/** Embedded Fuji corrections resampled to a common form. radius knots are fractions of the HALF DIAGONAL. */
export interface LensProfile {
  name: string
  knots: number[]
  /** rSrc = rDst * distortion[i] (scale factor, 1 = none) already normalised so image fills frame */
  distortion: number[]
  /** per-channel extra radial scale relative to green */
  caRed: number[]; caBlue: number[]
  /** gain to MULTIPLY by in linear light (>= 1) */
  vignetting: number[]
}

export type PixelLevel = 'small' /* 1024 */ | 'preview' /* 2560 long edge */ | 'full'

/** Decoded linear Rec.2020 pixels, as-shot WB applied, sensor clip = 1.0 (values may exceed 1 after highlight recovery). RGB half floats. */
export interface PixelSource { level: PixelLevel; width: number; height: number; data: Uint16Array }

/** Healed rectangle; RGBA half floats (premultiplied = NO; a = blend weight) in the pixel grid of `level`. */
export interface HealPatch { opId: string; x: number; y: number; w: number; h: number; data: Uint16Array }
export interface HealResult { level: PixelLevel; patches: HealPatch[]; /** sources the server chose */ sources: Record<string, HealSource> }

export interface BlemishCandidate { x: number; y: number; r: number; score: number /*0..1*/; minSensitivity: number /*0..100, shown from this setting on*/; kind: 'skin' | 'dust' | 'spot' }

export interface AiMask { width: number; height: number; data: Uint8Array /* alpha, source space */; kind: string; confidence: number }

export interface Collection { id: string; name: string; kind: 'manual' | 'smart'; rules: FilterState | null; photoIds: string[]; createdAt: string }

export interface FilterState {
  text: string; ratingMin: number; flags: Flag[]; labels: ColorLabel[]; edited: boolean | null
  camera: string | null; lens: string | null; film: string | null; isoMin: number | null; isoMax: number | null
  dateFrom: string | null; dateTo: string | null; keyword: string | null
}
export const EMPTY_FILTER: FilterState = { text: '', ratingMin: 0, flags: [], labels: [], edited: null, camera: null, lens: null, film: null, isoMin: null, isoMax: null, dateFrom: null, dateTo: null, keyword: null }

export interface Preset {
  id: string; name: string; group: string; description?: string; builtin: boolean; favorite?: boolean
  /** only the sections it touches */
  edit: DeepPartial<EditParams>
}

export interface ExportSettings {
  format: 'jpeg' | 'tiff' | 'png' | 'webp'; quality: number /*1..100*/; bits: 8 | 16
  colorSpace: 'srgb' | 'display-p3' | 'adobe-rgb'
  resize: { mode: 'none' | 'longEdge' | 'shortEdge' | 'megapixels' | 'fit'; value: number; value2?: number; noUpscale: boolean }
  sharpen: 'none' | 'screen' | 'print-matte' | 'print-glossy'; sharpenAmount: 'low' | 'standard' | 'high'
  /** folder path; '' = "Exports" subfolder beside the original */
  dest: string
  /** tokens: {name} {seq} {date} {camera} {rating} */
  naming: string; conflict: 'rename' | 'overwrite' | 'skip'
  metadata: 'all' | 'copyright' | 'none'; stripGps: boolean
  watermark: { enabled: boolean; text: string; position: 'br' | 'bl' | 'tr' | 'tl' | 'center'; opacity: number; size: number }
  /** set for each export and never saved: photos exported together that share a name are numbered instead of replacing each other */
  run?: string
}
export const DEFAULT_EXPORT: ExportSettings = {
  format: 'jpeg', quality: 92, bits: 8, colorSpace: 'srgb', resize: { mode: 'none', value: 2048, noUpscale: true },
  sharpen: 'screen', sharpenAmount: 'standard', dest: '', naming: '{name}', conflict: 'rename', metadata: 'all', stripGps: false,
  watermark: { enabled: false, text: '', position: 'br', opacity: 60, size: 3 },
}

/** How the photo that settings came from was shot. What is present is evened out against each photo they go to. */
export interface SettingsFit {
  /** its medianEv: exposure makes up the difference, so every photo ends up as bright as this one */
  ev?: number
  /** its as-shot white balance: a custom one is applied as the same shift from each photo's own, an automatic one is measured again */
  wb?: { temp: number; tint: number }
  /** its film simulation, for photos shot with another one while the look is 'auto' */
  film?: string
}
/** Batch recipe: an ordered list of steps run against each selected photo. */
export type RecipeStep =
  | { type: 'preset'; presetId: string; amount: number /*0..200*/ }
  | { type: 'settings'; edit: DeepPartial<EditParams>; sections: SectionKey[]; /** size of the photo they came from, so that a crop keeps its shape */ size?: { width: number; height: number }; /** adapt to each photo instead of copying the numbers */ fit?: SettingsFit }
  | { type: 'autoTone'; strength: number /*0..100*/ }
  | { type: 'autoWb' }
  | { type: 'matchExposure' } // even out brightness across the whole group
  | { type: 'autoStraighten' }
  | { type: 'blemish'; scope: 'skin' | 'dust' | 'all'; sensitivity: number /*0..100*/ }
  | { type: 'crop'; aspect: number }
  | { type: 'meta'; rating?: number; label?: ColorLabel; addKeywords?: string[]; copyright?: string }
  | { type: 'export'; settings: ExportSettings }
export interface Recipe { id: string; name: string; description: string; builtin: boolean; steps: RecipeStep[]
  /** 'onTop' keeps each photo's existing edit; 'fresh' resets first (crop/heals/masks are always kept) */
  base: 'onTop' | 'fresh' }

export interface AnalyzeResult {
  /** suggested basic panel */
  tone: Partial<EditParams['basic']>
  wb: { temp: number; tint: number }
  straighten: { angle: number; confidence: number }
  /** log2 of median luminance after baselineEv; used by matchExposure */
  medianEv: number
}

export interface Job { id: string; kind: string; title: string; done: number; total: number; state: 'running' | 'done' | 'error' | 'cancelled'; message: string; /** imports: the importId of the photos this job adds */ importId?: string }
export interface Snapshot { id: string; photoId: string; name: string; createdAt: string; edit: EditParams }
/** a Google Drive that Google's own app keeps on this computer */
export interface DriveAccount { account: string; path: string }
export interface FsEntry { name: string; path: string; isDir: boolean; photoCount: number }
export interface FsListing { path: string; parent: string | null; entries: FsEntry[]; places: { name: string; path: string; kind: 'home' | 'pictures' | 'volume' | 'desktop' | 'camera' | 'downloads' }[]; photoCount: number }
export interface AppConfig { version: string; platform: string; dataDir: string; cacheBytes: number; cacheLimitBytes: number; ai: { subject: boolean; face: boolean; inpaint: boolean }; settings: Record<string, any> }
/** Neural-net add-ons. Bundled ones ship with the app; the rest download only when asked. */
export interface ModelAddon { name: string; title: string; purpose: 'subject' | 'face' | 'object' | 'inpaint'; licence: string; bytes: number; bundled: boolean; installed: boolean; downloading: boolean }
