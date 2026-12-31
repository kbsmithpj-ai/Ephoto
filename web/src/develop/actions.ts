/** Edit operations shared by panels, toolbar and shortcuts. */
import { api } from '../api/client'
import { applyPreset } from '../presets'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import { levelAngle } from '../recipes/steps'
import { defaultEdit, LOCAL_ZERO, same, uid, type EditParams, type LocalAdjust, type Mask, type MaskComponent, type MaskShape, type SectionKey } from '../types/edits'
import type { AnalyzeResult, Preset } from '../types/models'
import { toast } from '../ui/toast'
import { flipCrop, flipOrient, fromCrop, FULL_CROP, isFull, rotateCrop, rotateOrient, type Crop } from './geometry'
import { useUi } from './ui'

export const DEFAULTS = defaultEdit()
export const dev = () => useDevelop.getState()
export const ui = () => useUi.getState()

export const get = (o: any, path: string): any => { for (const k of path.split('.')) o = o?.[k]; return o }
export const patch = (path: string, v: unknown, label: string, commit: boolean) =>
  dev().update(path.split('.').reduceRight<any>((acc, k) => ({ [k]: acc }), v), label, { commit })

/** Replace the live edit without cloning everything (brush strokes can be large). With a label it becomes a history step, otherwise follow with commit(label). */
export const live = (fn: (e: EditParams) => EditParams, label?: string) => { useDevelop.setState((s) => ({ edit: fn(s.edit) })); if (label) dev().commit(label) }

export const sectionModified = (e: EditParams, keys: SectionKey[]) => keys.some((k) => !same(e[k], DEFAULTS[k]))
export const pick = (e: EditParams, keys: SectionKey[]): Partial<EditParams> => Object.fromEntries(keys.map((k) => [k, e[k]]))
export const resetSections = (keys: SectionKey[], label: string) => dev().update(pick(DEFAULTS, keys), `Reset ${label.toLowerCase()}`)

// ------------------------------------------------------------ analysis
const analysis = new Map<string, Promise<AnalyzeResult>>()
/** Measure the open photo, then use the result if it is still open. null when that didn't work out. */
async function analyzed<T>(problem: string, use: (a: AnalyzeResult) => T): Promise<T | null> {
  const id = dev().photoId
  if (!id) return null
  try {
    let p = analysis.get(id)
    if (!p) { p = api.analyze(id); analysis.set(id, p); p.catch(() => analysis.delete(id)) }
    const a = await p
    return dev().photoId === id ? use(a) : null
  } catch (e) { toast.error(problem, e); return null }
}
export const autoTone = () => analyzed('Couldn’t work out auto settings', (a) => dev().update((e) => { Object.assign(e.basic, a.tone) }, 'Auto light'))
export function autoWb() {
  const i = dev().info
  if (i) dev().update({ wb: { mode: 'auto', temp: Math.round(i.autoWb.temp), tint: Math.round(i.autoWb.tint) } }, 'Auto white balance')
}
export const autoStraighten = () => analyzed('Couldn’t analyze this photo', ({ straighten: s }) => {
  if (s.confidence < 0.2) { toast.show('No clear horizon or verticals found', 'Draw a line along something level instead.'); return null }
  if (Math.abs(s.angle) < 0.05) toast.show('Already level')
  return levelAngle(s.angle, dev().edit)
})

// ------------------------------------------------------------ geometry
/** turn or mirror the photo, and with it the saved crop and the one being drawn */
function reframe(orient: EditParams['orient'], frame: (c: Crop) => Crop, label: string) {
  const { crop: saved } = dev().edit, c = ui().crop
  dev().update({ orient, crop: saved && frame(saved) }, label)
  if (c) ui().set({ crop: frame(c) })
}
export const rotate90 = (dir: 1 | -1) => reframe(rotateOrient(dev().edit.orient, dir), (c) => rotateCrop(c, dir), dir === 1 ? 'Rotate right' : 'Rotate left')
export const flip = (axis: 'h' | 'v') => reframe(flipOrient(dev().edit.orient, axis), (c) => flipCrop(c, axis), axis === 'h' ? 'Flip horizontal' : 'Flip vertical')
export function commitCrop() {
  const c = ui().crop
  if (!c) return
  const next = fromCrop(c)
  ui().set({ crop: null, levelTool: false })
  if (!same(next, dev().edit.crop)) dev().update({ crop: next }, isFull(c) ? 'Reset crop' : 'Crop')
}
function enterCrop() {
  const { edit: e, info: i } = dev()
  if (!i) return
  // a fresh crop starts locked to the photo's own shape
  const aspect = e.orient.turns % 2 ? i.height / i.width : i.width / i.height
  ui().set({ crop: e.crop ?? { ...FULL_CROP, aspect } })
}
// the crop tool stays open from photo to photo, and follows undo, paste, snapshots and reset: a stale frame would be saved over them on leaving
useDevelop.subscribe((a, b) => {
  if (a.tool === 'crop' && (a.info !== b.info || (ui().crop && !(same(a.edit.crop, b.edit.crop) && same(a.edit.orient, b.edit.orient))))) enterCrop()
})

// ------------------------------------------------------------ full view
/** Show the photo over the whole window, or go back to the panels and the zoom from before. */
export function setFull(on: boolean) {
  const { full, view, set } = ui()
  if (on === !!full) return
  set(full ? { full: null, view: full } : { full: view, view: { mode: 'fit', zoom: view.zoom, cx: 0.5, cy: 0.5 } })
}

// ------------------------------------------------------------ tools
export function setTool(t: ReturnType<typeof dev>['tool']) {
  const cur = dev().tool
  if (cur === 'crop' && ui().crop) commitCrop()
  const next = cur === t ? 'none' : t
  if (next !== 'none') setFull(false) // tools need their panel
  ui().set({ drawing: null, targeted: null, spotView: false, levelTool: false, maskPeek: false, preview: null })
  if (ui().blemish.drawing) ui().patch('blemish', { drawing: false })
  if (next !== 'heal') ui().set({ hideHeals: false })
  if (next === 'crop') enterCrop()
  useDevelop.setState({ tool: next })
}
/** Leave the crop tool without keeping changes. */
export function cancelCrop() { ui().set({ crop: null, levelTool: false }); useDevelop.setState({ tool: 'none' }) }

// ------------------------------------------------------------ presets
function putPreset(p: Omit<NonNullable<ReturnType<typeof ui>['applied']>, 'result'>, label?: string) {
  const result = applyPreset(p.base, p.preset, p.amount)
  live(() => result)
  ui().set({ applied: { ...p, result } })
  if (label) dev().commit(label)
}
export function applyPresetNow(preset: Preset, amount = 100) {
  const { edit, photoId, info } = dev(), a = ui().applied
  if (!photoId || !info) return
  ui().set({ preview: null })
  // applying another preset right after one replaces it rather than stacking
  putPreset({ photoId, preset, amount, base: a?.photoId === photoId && a.result === edit ? a.base : edit }, preset.name)
}
export function setPresetAmount(amount: number, commit: boolean) {
  const a = ui().applied
  if (a && dev().photoId === a.photoId) putPreset({ ...a, amount }, commit ? `${a.preset.name} at ${Math.round(amount)}%` : undefined)
}

// ------------------------------------------------------------ masks
export const newComponent = (shape: MaskShape, op: MaskComponent['op'] = 'add'): MaskComponent => ({ id: uid(), op, invert: false, shape })
export const SHAPE_NAME: Record<string, string> = {
  brush: 'Brush', linear: 'Linear gradient', radial: 'Radial gradient', luminance: 'Luminance range', color: 'Color range',
  subject: 'Subject', background: 'Background', sky: 'Sky', skin: 'Skin', face: 'Face', object: 'Object',
}
export const shapeName = (s: MaskShape) => SHAPE_NAME[s.type === 'ai' ? s.kind : s.type]

export function addMask(shape: MaskShape, name?: string, adjust?: Partial<LocalAdjust>, commit = true): Mask {
  const { edit } = dev()
  const base = name ?? shapeName(shape)
  const n = edit.masks.filter((m) => m.name === base || m.name.startsWith(base + ' ')).length
  const m: Mask = { id: uid(), name: n ? `${base} ${n + 1}` : base, enabled: true, invert: false, amount: 100, components: [newComponent(shape)], adjust: { ...LOCAL_ZERO, ...adjust } }
  live((e) => ({ ...e, masks: [...e.masks, m] }), commit ? `Add mask: ${m.name}` : undefined)
  dev().set({ activeMaskId: m.id })
  ui().set({ activeComponentId: m.components[0].id })
  return m
}
/** the list with the item of this id changed */
export const byId = <T extends { id: string }>(list: T[], id: string, fn: (x: T) => T) => list.map((x) => (x.id === id ? fn(x) : x))
export const mapMask = (id: string, fn: (m: Mask) => Mask, label?: string) => live((e) => ({ ...e, masks: byId(e.masks, id, fn) }), label)
export const mapComponent = (maskId: string, compId: string, fn: (c: MaskComponent) => MaskComponent, label?: string) =>
  mapMask(maskId, (m) => ({ ...m, components: byId(m.components, compId, fn) }), label)
export function deleteMask(id: string) {
  const m = dev().edit.masks.find((x) => x.id === id)
  live((e) => ({ ...e, masks: e.masks.filter((x) => x.id !== id) }), `Delete mask: ${m?.name ?? ''}`)
  if (dev().activeMaskId === id) dev().set({ activeMaskId: null })
}

// ------------------------------------------------------------ navigation
/** Move through the filmstrip and open the photo. */
export function stepPhoto(delta: number) {
  const id = useLibrary.getState().step(delta)
  if (id && id !== dev().photoId) openPhoto(id)
}
export function openPhoto(id: string) {
  // rating with auto-advance can move on while a slider is held: it lets go first, on the photo it belongs to
  document.activeElement?.dispatchEvent(new Event('pointercancel'))
  if (ui().crop) commitCrop()
  void dev().open(id)
}
/** load a photo again: its file came back, or opening it failed */
export const reopen = (id: string) => { useDevelop.setState({ photoId: null }); void dev().open(id) }
