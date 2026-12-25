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
  maskOverlay?: { maskId: string } | null
  /** high-contrast edge view that makes sensor dust and skin blemishes pop, threshold 0..1 */
  spotView?: { threshold: number } | null
  /** greyscale preview of sharpening mask / etc. */
  debug?: 'sharpenMask' | null
}
/** 8-bit sRGB, RGBA */
export interface Picture { width: number; height: number; data: Uint8ClampedArray }
/** colour under a point: linear work RGB (pre look/tone; for WB picker + colour range) and 8-bit display RGB */
export interface Picked { linear: [number, number, number]; rgb: [number, number, number] }
export interface Histogram { r: Uint32Array; g: Uint32Array; b: Uint32Array; l: Uint32Array /* 256 bins each, display-encoded */; clipLow: boolean; clipHigh: boolean }

/** 3D LUT. Input: work-space linear RGB -> LOOK_LOG encode per channel -> lookup. Output: display-referred, sRGB-transfer-encoded Rec.2020-primaries RGB 0..1. */
export interface LookLut { size: number /* 33 */; data: Float32Array /* size^3*3, r fastest */; mono: boolean }
/** log encoding for look LUT input: 0.18 linear maps to 0.5; covers -9..+9 EV around grey */
export const LOOK_LOG = { grey: 0.18, minEv: -9, maxEv: 9 } as const
export const lookDecode = (t: number): number => LOOK_LOG.grey * 2 ** (t * (LOOK_LOG.maxEv - LOOK_LOG.minEv) + LOOK_LOG.minEv)
export const aiMaskKey = (kind: string, point?: [number, number]): string => (point ? `${kind}@${point[0].toFixed(4)},${point[1].toFixed(4)}` : kind)
