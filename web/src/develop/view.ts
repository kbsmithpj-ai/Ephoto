/** The live canvas: owns the EditorSession, turns stores into render requests, and maps between screen, output and source space. */
import { create } from 'zustand'
import type { Histogram, RenderOptions, ViewState } from '../engine/types'
import { EditorSession, type SessionState } from '../services/editorSession'
import { useDevelop } from '../state/develop'
import type { EditParams } from '../types/edits'
import { dev, ui } from './actions'
import { clamp, clampCentre, fillZoom, fitZoom, largest, type Crop, type Pt, type Size, type Valid } from './geometry'
import { useUi } from './ui'

export let session: EditorSession | null = null
/** mirrors SessionState for React */
export const useSession = create<SessionState & { unsupported: string | null }>(() => ({ photoId: null, level: null, busy: { pixels: false, full: false, heal: false, mask: false }, error: null, unsupported: null }))

// ------------------------------------------------------------ sizes
/** full photo after turns, before crop */
export function photoSize(e: EditParams = dev().edit): Size {
  const i = dev().info
  if (!i) return { w: 3, h: 2 }
  return e.orient.turns % 2 ? { w: i.height, h: i.width } : { w: i.width, h: i.height }
}
export function outSize(e: EditParams = dev().edit): Size {
  const p = photoSize(e)
  return e.crop ? { w: Math.max(1, p.w * e.crop.w), h: Math.max(1, p.h * e.crop.h) } : p
}
export const shown = (): EditParams => {
  const e = ui().preview ?? dev().edit
  return ui().hideHeals && e.heals.length ? { ...e, heals: [] } : e
}

// ------------------------------------------------------------ view
export const CROP_PAD = 56
/** crop tool: screen px per photo px. The frame stays centred; the photo moves and turns under it. */
export function cropScale(c: Crop, p: Size): number {
  const s = ui().stage, box = Math.min((s.w - CROP_PAD * 2) / (c.w * p.w), (s.h - CROP_PAD * 2) / (c.h * p.h))
  return Math.min(box, Math.min((s.w - 40) / p.w, (s.h - 40) / p.h) * 3)
}
export const cropView = { scale: 1 }

export function currentView(): ViewState {
  const { stage, view, crop } = ui(), k = stage.dpr
  if (crop) {
    const p = photoSize(), z = Math.min(cropView.scale * k, 3200 / Math.max(p.w, p.h))
    return { width: Math.max(1, Math.round(p.w * z)), height: Math.max(1, Math.round(p.h * z)), zoom: z, cx: 0.5, cy: 0.5 }
  }
  const out = outSize(shown()), width = Math.max(1, Math.round(stage.w * k)), height = Math.max(1, Math.round(stage.h * k))
  const zoom = view.mode === 'fit' ? fitZoom(out, stage) : view.mode === 'fill' ? fillZoom(out, stage) : view.zoom
  const [cx, cy] = clampCentre(view.mode === 'fit' ? 0.5 : view.cx, view.mode === 'fit' ? 0.5 : view.cy, zoom, out, stage)
  return { width, height, zoom, cx, cy }
}
export function renderOptions(): RenderOptions {
  const u = ui(), d = dev()
  const o: RenderOptions = { clipping: d.clipping }
  if (u.crop) { o.ignoreCrop = true; return o }
  if (d.before) o.before = true
  else if (d.compareSplit !== null) o.split = d.compareSplit
  if (d.tool === 'heal' && u.spotView) o.spotView = { threshold: u.spotThreshold }
  if (d.tool === 'mask' && d.activeMaskId && (u.maskOverlay || u.maskPeek)) o.maskOverlay = { maskId: d.activeMaskId }
  if (u.sharpenView) o.debug = 'sharpenMask'
  return o
}
let holdRender = false
/** Stop repainting while the crop frame is being dragged: only CSS moves. */
export const holdRenders = (on: boolean) => { holdRender = on; if (!on) requestRender() }
export function requestRender() {
  const { info } = dev()
  if (!session || !info || !ui().stage.w || holdRender) return
  const v = currentView()
  session.requestRender(shown(), v, renderOptions())
  session.wantFull(!ui().crop && session.needsFull(v))
}

export function zoomTo(zoom: number | 'fit' | 'fill', at?: { x: number; y: number }) {
  const u = ui(), v = currentView()
  if (u.crop) return
  if (zoom === 'fit' || zoom === 'fill') return void u.patch('view', { mode: zoom, cx: 0.5, cy: 0.5 })
  const out = outSize(shown()), fit = fitZoom(out, u.stage)
  const z = clamp(zoom, Math.min(fit, 0.05), 8), k = u.stage.dpr
  const px = at ? at.x * k - v.width / 2 : 0, py = at ? at.y * k - v.height / 2 : 0
  const ox = clamp(v.cx + px / (out.w * v.zoom), 0, 1), oy = clamp(v.cy + py / (out.h * v.zoom), 0, 1)
  const [cx, cy] = clampCentre(ox - px / (out.w * z), oy - py / (out.h * z), z, out, u.stage)
  u.set({ view: { mode: 'free', zoom: z, cx, cy }, lastZoom: z >= 0.45 ? z : u.lastZoom })
}
/** Smooth wheel / pinch zoom that settles into Fit instead of drifting around it. */
export function zoomBy(f: number, at: { x: number; y: number }) {
  const v = currentView(), fit = fitZoom(outSize(shown()), ui().stage)
  if (v.zoom * f <= fit * 1.02 && f < 1) return zoomTo('fit')
  zoomTo(v.zoom * f, at)
}
export function toggleZoom(at?: { x: number; y: number }) { ui().view.mode === 'free' ? zoomTo('fit') : zoomTo(Math.max(1, ui().lastZoom), at) }
export function panBy(dx: number, dy: number) {
  const v = currentView(), out = outSize(shown()), k = ui().stage.dpr
  if (ui().view.mode === 'fit') return
  const [cx, cy] = clampCentre(v.cx - (dx * k) / (out.w * v.zoom), v.cy - (dy * k) / (out.h * v.zoom), v.zoom, out, ui().stage)
  ui().patch('view', { cx, cy })
}

// ------------------------------------------------------------ mapping (css px relative to the stage <-> source space)
export function toSource(x: number, y: number): Pt | null {
  const k = ui().stage.dpr
  return session?.engine.canvasToSource(shown(), currentView(), x * k, y * k) ?? null
}
/** never null: far-outside points are clamped into the photo */
export function toSourceClamped(x: number, y: number): Pt | null {
  const p = toSource(x, y)
  return p && [clamp(p[0], 0, 1), clamp(p[1], 0, 1)]
}
export function toScreen(p: Pt): Pt | null {
  const k = ui().stage.dpr, c = session?.engine.sourceToCanvas(shown(), currentView(), p[0], p[1])
  return c ? [c[0] / k, c[1] / k] : null
}
/** css px per unit of source long edge */
export const longEdge = () => { const i = dev().info; return i ? Math.max(i.width, i.height) : 1 }
export const radiusToScreen = (r: number) => (r * longEdge() * currentView().zoom) / ui().stage.dpr
/** source-space delta between two screen points near `at` */
export function deltaToSource(at: Pt, dx: number, dy: number): Pt {
  const s = toScreen(at)
  if (!s) return [0, 0]
  const a = toSource(s[0], s[1]) ?? at, b = toSource(s[0] + dx, s[1] + dy)
  return b ? [b[0] - a[0], b[1] - a[1]] : [0, 0]
}

/** Photo-space validity test for crops; null when every point of the photo rectangle is real picture. */
export function cropValid(): Valid | undefined {
  const { edit: e, info } = dev(), t = e.transform
  if (!info || !session || !(t.vertical || t.horizontal || t.rotate || t.aspect || t.scale !== 100 || t.offsetX || t.offsetY || e.lens.manualDistortion)) return undefined
  const p = photoSize(e), v: ViewState = { width: p.w, height: p.h, zoom: 1, cx: 0.5, cy: 0.5 }, eng = session.engine
  return (x, y) => { const s = eng.canvasToSource(e, v, x * p.w, y * p.h, { ignoreCrop: true }); return !!s && s[0] > -0.002 && s[1] > -0.002 && s[0] < 1.002 && s[1] < 1.002 }
}
export function constrainNow() {
  const e = dev().edit, p = photoSize(e), c = e.crop, valid = cropValid()
  const aspect = c ? (c.w * p.w) / (c.h * p.h) : p.w / p.h
  const n = largest(c?.angle ?? 0, aspect, p, valid)
  dev().update({ crop: n.w > 0.999 && n.h > 0.999 && !n.angle ? null : { ...n, aspect: c?.aspect ?? null } }, 'Crop away empty edges')
}

// ------------------------------------------------------------ live readouts, outside React
export interface Readout { rgb: [number, number, number]; linear: [number, number, number]; x: number; y: number }
const histSubs = new Set<(h: Histogram) => void>(), readSubs = new Set<(r: Readout | null) => void>()
let lastHist: Histogram | null = null, histTimer = 0, histAt = 0
export const onHistogram = (f: (h: Histogram) => void) => { histSubs.add(f); if (lastHist) f(lastHist); return () => void histSubs.delete(f) }
export const onReadout = (f: (r: Readout | null) => void) => { readSubs.add(f); return () => void readSubs.delete(f) }
function updateHist() {
  histTimer = 0; histAt = performance.now()
  const h = session?.histogram()
  if (h) { lastHist = h; histSubs.forEach((f) => f(h)) }
}
let readRaf = 0
export function readAt(x: number, y: number) {
  cancelAnimationFrame(readRaf)
  readRaf = requestAnimationFrame(() => {
    const k = ui().stage.dpr, p = session?.state.level && !ui().crop ? session.pick(x * k, y * k) : null
    readSubs.forEach((f) => f(p ? { ...p, x, y } : null))
  })
}
export const clearReadout = () => { cancelAnimationFrame(readRaf); readSubs.forEach((f) => f(null)) }

// ------------------------------------------------------------ lifecycle
function storeSources(photoId: string, sources: Record<string, { dx: number; dy: number } | null>) {
  const s = dev()
  if (s.photoId !== photoId || !s.edit.heals.some((h) => !h.source && sources[h.id])) return
  const edit = { ...s.edit, heals: s.edit.heals.map((h) => (!h.source && sources[h.id] ? { ...h, source: sources[h.id] } : h)) }
  const top = s.history[s.index]
  // rewrite the newest history entry so the choice is saved with it and undo stays one step
  if (top && top.edit === s.edit && s.index === s.history.length - 1 && s.index > 0) {
    useDevelop.setState({ edit, history: s.history.slice(0, -1), index: s.index - 1 })
    dev().commit(top.label)
  } else useDevelop.setState({ edit })
}

export function attach(canvas: HTMLCanvasElement): () => void {
  try { session = new EditorSession(canvas) } catch (e) {
    useSession.setState({ unsupported: (e as Error).message })
    return () => {}
  }
  const s = session
  useSession.setState({ ...s.state, unsupported: null })
  s.onState = (st) => useSession.setState({ ...st, busy: { ...st.busy } })
  s.onHealSources = storeSources
  s.onFrame = () => { if (!histTimer) histTimer = window.setTimeout(updateHist, Math.max(0, 70 - (performance.now() - histAt))) }
  const load = () => { const i = dev().info; if (i) { s.load(i); requestRender() } }
  load()
  const un1 = useDevelop.subscribe((a, b) => {
    // the original stays up after a tap on \ only until something changes, so edits are never made blind
    if (a.before && b.before && a.photoId === b.photoId && (a.edit !== b.edit || a.tool !== b.tool)) { dev().set({ before: false }); return }
    if (a.info !== b.info && a.info) load()
    else if (a.edit !== b.edit || a.before !== b.before || a.compareSplit !== b.compareSplit || a.clipping !== b.clipping || a.tool !== b.tool || a.activeMaskId !== b.activeMaskId) requestRender()
  })
  const un2 = useUi.subscribe((a, b) => {
    if (a.stage !== b.stage || a.view !== b.view || a.preview !== b.preview || a.hideHeals !== b.hideHeals || a.spotView !== b.spotView || a.spotThreshold !== b.spotThreshold || a.maskOverlay !== b.maskOverlay
      || a.maskPeek !== b.maskPeek || a.sharpenView !== b.sharpenView || !a.crop !== !b.crop) requestRender()
  })
  if (import.meta.env.DEV) (window as any).__dv = { session: s, ui: useUi, dev: useDevelop }
  return () => { un1(); un2(); clearTimeout(histTimer); histTimer = 0; s.dispose(); if (session === s) session = null; lastHist = null }
}
