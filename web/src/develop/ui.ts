/** Develop view UI state: panels, tool options, canvas view. Never holds edit data. */
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import type { EditParams, HealOp, HslChannel, MaskComponent } from '../types/edits'
import type { BlemishCandidate, Preset } from '../types/models'
import type { Crop } from './geometry'

export type LeftTab = 'presets' | 'looks' | 'history' | 'snapshots'
export const CROP_OVERLAYS = { thirds: 'Rule of thirds', golden: 'Golden ratio', spiral: 'Golden spiral', diagonal: 'Diagonals', grid: 'Grid', none: 'None' }
export type CropOverlay = keyof typeof CROP_OVERLAYS

const KEY = 'ephoto.develop'
/** remembered between visits */
const KEPT = {
  left: true, right: true, film: true, leftTab: 'presets' as LeftTab, solo: false,
  /** open sections by id */
  sections: { light: true, curve: false, mixer: false, grade: false, detail: false, lens: false, transform: false, effects: false, calibration: false } as Record<string, boolean>,
  /** last non-fit zoom, for the fit/100% toggle */
  lastZoom: 1,
  heal: { mode: 'heal' as HealOp['mode'], size: 0.012, feather: 0.35, opacity: 1 },
  spotThreshold: 0.5,
  brush: { size: 0.05, feather: 0.6, flow: 0.8, erase: false },
  cropOverlay: 'thirds' as CropOverlay,
}
const START = {
  stage: { w: 0, h: 0, dpr: 1 },
  view: { mode: 'fit' as 'fit' | 'fill' | 'free', zoom: 0.1, cx: 0.5, cy: 0.5 },
  spaceHeld: false, altHeld: false,

  /** temporary replacement for the edit on the main canvas (hover preview) */
  preview: null as EditParams | null,
  /** preset applied last, so its amount can still be tuned */
  applied: null as { photoId: string; preset: Preset; base: EditParams; result: EditParams; amount: number } | null,

  pins: true, hideHeals: false, spotView: false,
  blemish: {
    scope: 'skin' as 'skin' | 'dust' | 'all', sensitivity: 50, spots: null as BlemishCandidate[] | null, excluded: new Set<number>(),
    /** source space */
    region: null as { x: number; y: number; w: number; h: number } | null,
    drawing: false, busy: false, error: null as string | null,
  },

  activeComponentId: null as string | null, maskOverlay: false,
  /** true while the overlay flashes or a mask is being painted */
  maskPeek: false,
  /** hold the canvas at this shape type until the user draws it */
  drawing: null as null | { kind: 'linear' | 'radial' | 'object' | 'color' | 'brush'; maskId: string | null; op: MaskComponent['op'] },

  crop: null as Crop | null, levelTool: false,
  /** drag on the photo to change whatever colour or tone is under the pointer */
  targeted: null as { kind: 'hue' | 'sat' | 'lum' | 'bw' | 'curve' } | null,
  /** hue channel under the pointer while targeting */
  hoverChannel: null as HslChannel | null,
  sharpenView: false,
}
type UiState = typeof KEPT & typeof START & {
  set(p: Partial<UiState>): void
  patch<K extends 'heal' | 'brush' | 'blemish' | 'view'>(k: K, p: Partial<UiState[K]>): void
}
const KEEP = Object.keys(KEPT) as (keyof typeof KEPT)[]
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') } catch { return {} } })()

export const useUi = create<UiState>((set) => ({
  ...KEPT, ...START, ...saved,
  set,
  patch(k, p) { set((s) => ({ [k]: { ...s[k], ...p } }) as Partial<UiState>) },
}))

/** several fields at once; draws again only when one of them changes */
export const useUiOf = <K extends keyof UiState>(...keys: K[]) => useUi(useShallow((s) => Object.fromEntries(keys.map((k) => [k, s[k]])) as Pick<UiState, K>))
/** has any of these fields been replaced? */
export const differ = <T>(a: T, b: T, keys: readonly (keyof T)[]) => keys.some((k) => a[k] !== b[k])
let t: ReturnType<typeof setTimeout> | undefined
useUi.subscribe((s, p) => {
  if (!differ(s, p, KEEP)) return
  clearTimeout(t)
  t = setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(KEEP.map((k) => [k, s[k]])))) } catch { /* private mode */ } }, 300)
})
