/** Edit operations shared by panels, toolbar and shortcuts. */
import { api } from '../api/client'
import { applyPreset } from '../presets'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import { levelAngle } from '../recipes/steps'
import type { DeepPartial, EditParams, LocalAdjust, Mask, MaskComponent, MaskShape, SectionKey } from '../types/edits'
import { defaultEdit, LOCAL_ZERO, SECTIONS, uid } from '../types/edits'
import type { AnalyzeResult, Preset } from '../types/models'
import { toast } from '../ui/toast'
import { flipCrop, flipEdit, fromCrop, isFull, rotateCrop, rotateEdit, toCrop } from './geometry'
import { useUi } from './ui'

export const DEFAULTS = defaultEdit()
export const dev = () => useDevelop.getState()
export const ui = () => useUi.getState()

export const get = (o: any, path: string): any => { for (const k of path.split('.')) o = o?.[k]; return o }
export const nest = (path: string, v: unknown): any => path.split('.').reduceRight((acc: any, k) => ({ [k]: acc }), v)
export const patch = (path: string, v: unknown, label: string, commit: boolean) => dev().update(nest(path, v) as DeepPartial<EditParams>, label, { commit })

/** Replace the live edit without cloning everything (brush strokes can be large). Follow with commit(label). */
export const live = (fn: (e: EditParams) => EditParams) => useDevelop.setState((s) => ({ edit: fn(s.edit) }))

export const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
export const sectionModified = (e: EditParams, keys: SectionKey[]) => keys.some((k) => !same(e[k], DEFAULTS[k]))
export const resetSections = (keys: SectionKey[], label: string) => dev().update((e) => { const d = defaultEdit(); for (const k of keys) (e as any)[k] = (d as any)[k] }, `Reset ${label.toLowerCase()}`)
export const sectionLabel = (k: SectionKey) => SECTIONS.find((s) => s.key === k)?.label ?? k

// ------------------------------------------------------------ analysis
const analysis = new Map<string, Promise<AnalyzeResult>>()
export function analyze(id: string): Promise<AnalyzeResult> {
  let p = analysis.get(id)
  if (!p) { p = api.analyze(id); analysis.set(id, p); p.catch(() => analysis.delete(id)) }
  return p
}
export async function autoTone() {
  const id = dev().photoId
  if (!id) return
  try {
    const a = await analyze(id)
    if (dev().photoId !== id) return
    dev().update((e) => { Object.assign(e.basic, a.tone) }, 'Auto light')
  } catch (e) { toast.error('Couldn’t work out auto settings', (e as Error).message) }
}
export function autoWb() {
  const i = dev().info
  if (i) dev().update({ wb: { mode: 'auto', temp: Math.round(i.autoWb.temp), tint: Math.round(i.autoWb.tint) } }, 'Auto white balance')
}
export async function autoStraighten() {
  const id = dev().photoId
  if (!id) return null
  try {
    const { straighten: s } = await analyze(id)
    if (dev().photoId !== id) return null
    if (s.confidence < 0.2) { toast.show('No clear horizon or verticals found', 'Draw a line along something level instead.'); return null }
    if (Math.abs(s.angle) < 0.05) toast.show('Already level')
    return levelAngle(s.angle, dev().edit)
  } catch (e) { toast.error('Couldn’t analyze this photo', (e as Error).message); return null }
}

// ------------------------------------------------------------ geometry
export function rotate90(dir: 1 | -1) {
  dev().update({ ...rotateEdit(dev().edit, dir) }, dir === 1 ? 'Rotate right' : 'Rotate left')
  const c = ui().crop
  if (c) ui().set({ crop: rotateCrop(c, dir) })
}
export function flip(axis: 'h' | 'v') {
  dev().update({ ...flipEdit(dev().edit, axis) }, axis === 'h' ? 'Flip horizontal' : 'Flip vertical')
  const c = ui().crop
  if (c) ui().set({ crop: flipCrop(c, axis) })
}
export function commitCrop() {
  const c = ui().crop
  if (!c) return
  const next = fromCrop(c)
  ui().set({ crop: null, levelTool: false })
  if (!same(next && { ...next }, dev().edit.crop)) dev().update({ crop: next }, isFull(c) ? 'Reset crop' : 'Crop')
}
export function enterCrop() {
  const { edit: e, info: i } = dev()
  if (!i) return
  // a fresh crop starts locked to the photo's own shape
  const aspect = e.orient.turns % 2 ? i.height / i.width : i.width / i.height
  ui().set({ crop: e.crop ? toCrop(e.crop) : { ...toCrop(null), aspect } })
}

// ------------------------------------------------------------ tools
export function setTool(t: ReturnType<typeof dev>['tool']) {
  const cur = dev().tool
  if (cur === 'crop' && ui().crop) commitCrop()
  const next = cur === t ? 'none' : t
  ui().set({ drawing: null, targeted: null, spotView: false, levelTool: false, maskPeek: false, preview: null })
  if (ui().blemish.drawing) ui().patch('blemish', { drawing: false })
  if (next !== 'heal') ui().set({ hideHeals: false })
  if (next === 'crop') enterCrop()
  useDevelop.setState({ tool: next })
}
/** Leave the crop tool without keeping changes. */
export function cancelCrop() { ui().set({ crop: null, levelTool: false }); useDevelop.setState({ tool: 'none' }) }

// ------------------------------------------------------------ presets
export function applyPresetNow(p: Preset, amount = 100) {
  const { edit, photoId } = dev()
  if (!photoId) return
  const a = ui().applied
  // applying another preset right after one replaces it rather than stacking
  const base = a && a.photoId === photoId && a.result === edit ? a.base : edit
  const result = applyPreset(base, p, amount)
  ui().set({ preview: null })
  dev().update((e) => { for (const k of Object.keys(e)) delete (e as any)[k]; Object.assign(e, structuredClone(result)) }, p.name)
  ui().set({ applied: { photoId, preset: p, base, result: dev().edit, amount } })
}
export function setPresetAmount(amount: number, commit: boolean) {
  const a = ui().applied
  if (!a || dev().photoId !== a.photoId) return
  const result = applyPreset(a.base, a.preset, amount)
  live(() => result)
  ui().set({ applied: { ...a, amount, result } })
  if (commit) dev().commit(`${a.preset.name} at ${Math.round(amount)}%`)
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
  live((e) => ({ ...e, masks: [...e.masks, m] }))
  if (commit) dev().commit(`Add mask: ${m.name}`)
  dev().set({ activeMaskId: m.id })
  ui().set({ activeComponentId: m.components[0].id })
  return m
}
export const mapMask = (id: string, fn: (m: Mask) => Mask) => live((e) => ({ ...e, masks: e.masks.map((m) => (m.id === id ? fn(m) : m)) }))
export const mapComponent = (maskId: string, compId: string, fn: (c: MaskComponent) => MaskComponent) =>
  mapMask(maskId, (m) => ({ ...m, components: m.components.map((c) => (c.id === compId ? fn(c) : c)) }))
export function deleteMask(id: string) {
  const m = dev().edit.masks.find((x) => x.id === id)
  live((e) => ({ ...e, masks: e.masks.filter((x) => x.id !== id) }))
  dev().commit(`Delete mask: ${m?.name ?? ''}`)
  if (dev().activeMaskId === id) dev().set({ activeMaskId: null })
}

// ------------------------------------------------------------ navigation
/** Move through the filmstrip and open the photo. */
export function stepPhoto(delta: number) {
  const id = useLibrary.getState().step(delta)
  if (id && id !== dev().photoId) openPhoto(id)
}
export function openPhoto(id: string) {
  if (ui().crop) commitCrop()
  void dev().open(id)
}
