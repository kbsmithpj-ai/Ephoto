import type { EditParams } from '../types/edits'
import type { AiMask, ExportSettings, HealPatch, PhotoInfo, PixelSource } from '../types/models'

export interface ViewState {
  /** canvas backing size in device px */
  width: number; height: number
  /** device px per full-res photo px (1 = 100%) */
  zoom: number
  /** output(cropped)-space point 0..1 shown at the canvas centre */
  cx: number; cy: number
}
export interface RenderOptions {
  /** show uncropped photo with crop ignored (crop tool draws its own overlay). Straighten angle is NOT applied then. */
  ignoreCrop?: boolean
  /** render the untouched photo (before/after): keeps geometry, drops all colour/tone edits and heals */
  before?: boolean
  /** split before|after at this canvas x fraction */
  split?: number | null
  clipping?: { shadows: boolean; highlights: boolean }
  /** red overlay of this mask */
  maskOverlay?: { maskId: string; color?: [number, number, number]; opacity?: number; /** show mask as greyscale */ solo?: boolean } | null
  /** high-contrast edge view that makes sensor dust and skin blemishes pop, threshold 0..1 */
  spotView?: { threshold: number } | null
  /** greyscale preview of sharpening mask / etc. */
  debug?: 'sharpenMask' | null
}
export interface Histogram { r: Uint32Array; g: Uint32Array; b: Uint32Array; l: Uint32Array /* 256 bins each, display-encoded */; clipLow: boolean; clipHigh: boolean }

/**
 * One WebGL2 context bound to one canvas (HTML or Offscreen). DOM-free so it runs in workers.
 * All methods synchronous unless noted. Never throws on odd edit values; clamps.
 */
export interface Engine {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas
  readonly maxTexture: number
  /** new photo: drops previous textures */
  setPhoto(info: PhotoInfo, src: PixelSource): void
  /** swap in a different resolution of the same photo (keeps everything else) */
  setSource(src: PixelSource): void
  hasLevel(): PixelSource['level'] | null
  setPatches(patches: HealPatch[], level: PixelSource['level']): void
  /** key = aiMaskKey(kind, point) */
  setAiMask(key: string, mask: AiMask): void
  hasAiMask(key: string): boolean
  /** look id -> 3D LUT, supplied by looks/ ; 'auto' is resolved by the engine via info.filmSimulation */
  setLookResolver(fn: (id: string) => LookLut | null): void
  render(edit: EditParams, view: ViewState, opts?: RenderOptions): void
  /** histogram of the whole cropped output, computed at low res. Call after render; cheap enough for ~15 Hz */
  histogram(edit: EditParams): Histogram
  /** displayed colour under a canvas point: linear work RGB (pre look/tone; for WB picker + colour range) and 8-bit display RGB */
  pick(edit: EditParams, view: ViewState, x: number, y: number, opts?: RenderOptions): { linear: [number, number, number]; rgb: [number, number, number] } | null
  /** output size in full-res px after crop/turns */
  outputSize(edit: EditParams, opts?: Pick<RenderOptions, 'ignoreCrop'>): { width: number; height: number }
  /** coordinate mapping for overlays; canvas px <-> source space 0..1. null if outside the invertible area */
  canvasToSource(edit: EditParams, view: ViewState, x: number, y: number, opts?: Pick<RenderOptions, 'ignoreCrop'>): [number, number] | null
  sourceToCanvas(edit: EditParams, view: ViewState, x: number, y: number, opts?: Pick<RenderOptions, 'ignoreCrop'>): [number, number] | null
  /** render the finished photo to 8-bit sRGB RGBA at the given long edge (thumbnails, preset previews) */
  renderToRGBA(edit: EditParams, longEdge: number): { width: number; height: number; data: Uint8ClampedArray }
  /** full export: tiled render of the current source at target size, output sharpening + colour space + transfer applied. Async, yields between tiles. */
  renderExport(edit: EditParams, s: ExportSettings, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<{ width: number; height: number; bits: 8 | 16; data: Uint8Array | Uint16Array }>
  dispose(): void
}

/** 3D LUT. Input: work-space linear RGB -> LOOK_LOG encode per channel -> lookup. Output: display-referred, sRGB-transfer-encoded Rec.2020-primaries RGB 0..1. */
export interface LookLut { size: number /* 33 */; data: Float32Array /* size^3*3, r fastest */; mono: boolean }
/** log encoding for look LUT input: 0.18 linear maps to 0.5; covers -9..+9 EV around grey */
export const LOOK_LOG = { grey: 0.18, minEv: -9, maxEv: 9 } as const
export const lookEncode = (x: number): number => Math.min(1, Math.max(0, (Math.log2(Math.max(x, 1e-9) / LOOK_LOG.grey) - LOOK_LOG.minEv) / (LOOK_LOG.maxEv - LOOK_LOG.minEv)))
export const lookDecode = (t: number): number => LOOK_LOG.grey * 2 ** (t * (LOOK_LOG.maxEv - LOOK_LOG.minEv) + LOOK_LOG.minEv)
export const aiMaskKey = (kind: string, point?: [number, number]): string => (point ? `${kind}@${point[0].toFixed(4)},${point[1].toFixed(4)}` : kind)
