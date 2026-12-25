/** Develop view UI state: panels, tool options, canvas view. Never holds edit data. */
import { create } from 'zustand'
import type { EditParams, HslChannel } from '../types/edits'
import type { BlemishCandidate, Preset } from '../types/models'
import type { Crop } from './geometry'

export type LeftTab = 'presets' | 'looks' | 'history' | 'snapshots'
export type ViewMode = 'fit' | 'fill' | 'free'
export type CropOverlay = 'thirds' | 'golden' | 'spiral' | 'diagonal' | 'grid' | 'none'
export const CROP_OVERLAYS: CropOverlay[] = ['thirds', 'golden', 'spiral', 'diagonal', 'grid', 'none']

/** Drag on the photo to change whatever colour or tone is under the pointer. */
export type Targeted = { kind: 'hue' | 'sat' | 'lum' | 'bw' | 'curve' } | null

/** `at`: the lowest sensitivity at which the spot is offered */
export type FoundSpot = BlemishCandidate & { at: number }
export interface BlemishState {
  scope: 'skin' | 'dust' | 'all'
  sensitivity: number
  spots: FoundSpot[] | null
  /** the fainter spots, for sensitivities above 50, are still on their way */
  more: boolean
  excluded: Set<number>
  /** source space */
  region: { x: number; y: number; w: number; h: number } | null
  drawing: boolean
  busy: boolean
  error: string | null
}

interface UiState {
  left: boolean; right: boolean; film: boolean
  leftTab: LeftTab
  solo: boolean
  /** open sections by id */
  sections: Record<string, boolean>

  stage: { w: number; h: number; dpr: number }
  view: { mode: ViewMode; zoom: number; cx: number; cy: number }
  /** last non-fit zoom, for the fit/100% toggle */
  lastZoom: number
  spaceHeld: boolean
  altHeld: boolean

  /** temporary replacement for the edit on the main canvas (hover preview) */
  preview: EditParams | null
  /** preset applied last, so its amount can still be tuned */
  applied: { photoId: string; preset: Preset; base: EditParams; result: EditParams; amount: number } | null

  heal: { mode: 'heal' | 'clone' | 'fill'; size: number; feather: number; opacity: number }
  pins: boolean
  hideHeals: boolean
  spotView: boolean
  spotThreshold: number
  blemish: BlemishState

  brush: { size: number; feather: number; flow: number; erase: boolean }
  activeComponentId: string | null
  maskOverlay: boolean
  /** true while the overlay flashes or a mask is being painted */
  maskPeek: boolean
  /** hold the canvas at this shape type until the user draws it */
  drawing: null | { kind: 'linear' | 'radial' | 'object' | 'color' | 'brush'; maskId: string | null; op: 'add' | 'subtract' | 'intersect' }

  crop: Crop | null
  cropOverlay: CropOverlay
  levelTool: boolean

  targeted: Targeted
  /** hue channel under the pointer while targeting */
  hoverChannel: HslChannel | null
  sharpenView: boolean

  set(p: Partial<UiState>): void
  patch<K extends 'heal' | 'brush' | 'blemish' | 'view'>(k: K, p: Partial<UiState[K]>): void
}

const KEY = 'ephoto.develop'
const KEEP = ['left', 'right', 'film', 'leftTab', 'solo', 'sections', 'heal', 'brush', 'cropOverlay', 'spotThreshold', 'lastZoom'] as const
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') } catch { return {} } })()

export const emptyBlemish = (): BlemishState => ({ scope: 'skin', sensitivity: 50, spots: null, more: false, excluded: new Set(), region: null, drawing: false, busy: false, error: null })

export const useUi = create<UiState>((set) => ({
  left: true, right: true, film: true, leftTab: 'presets', solo: false,
  sections: { light: true, curve: false, mixer: false, grade: false, detail: false, lens: false, transform: false, effects: false, calibration: false },
  lastZoom: 1,
  heal: { mode: 'heal', size: 0.012, feather: 0.35, opacity: 1 },
  spotThreshold: 0.5,
  brush: { size: 0.05, feather: 0.6, flow: 0.8, erase: false },
  cropOverlay: 'thirds',
  ...saved,

  stage: { w: 0, h: 0, dpr: 1 }, view: { mode: 'fit', zoom: 0.1, cx: 0.5, cy: 0.5 }, spaceHeld: false, altHeld: false,
  preview: null, applied: null,
  pins: true, hideHeals: false, spotView: false, blemish: emptyBlemish(),
  activeComponentId: null, maskOverlay: false, maskPeek: false, drawing: null,
  crop: null, levelTool: false, targeted: null, hoverChannel: null, sharpenView: false,

  set(p) { set(p) },
  patch(k, p) { set((s) => ({ [k]: { ...s[k], ...p } }) as Partial<UiState>) },
}))

let t: ReturnType<typeof setTimeout> | undefined
useUi.subscribe((s, p) => {
  if (KEEP.every((k) => s[k] === p[k])) return
  clearTimeout(t)
  t = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(KEEP.map((k) => [k, s[k]])))) } catch { /* private mode */ } }, 300)
})
