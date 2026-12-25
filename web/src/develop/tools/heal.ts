/** Heal operations and the blemish finder. */
import { api } from '../../api/client'
import { useDevelop } from '../../state/develop'
import type { HealOp } from '../../types/edits'
import { uid } from '../../types/edits'
import type { BlemishCandidate } from '../../types/models'
import { toast } from '../../ui/toast'
import { dev, live, ui } from '../actions'
import type { Pt } from '../geometry'

export const MODE_NAME: Record<HealOp['mode'], string> = { heal: 'Heal', clone: 'Clone', fill: 'Erase object' }
export const makeOp = (shape: HealOp['shape'], over?: Partial<HealOp>): HealOp => {
  const h = ui().heal
  return { id: uid(), mode: h.mode, shape, source: null, feather: h.feather, opacity: h.opacity, seed: 0, origin: 'manual', enabled: true, ...over }
}
export function addHeal(op: HealOp) {
  live((e) => ({ ...e, heals: [...e.heals, op] }))
  dev().commit(op.mode === 'fill' ? 'Erase object' : op.shape.type === 'spot' ? `${MODE_NAME[op.mode]} spot` : `${MODE_NAME[op.mode]} brush`)
  dev().set({ activeHealId: op.id })
}
export const mapHeal = (id: string, fn: (h: HealOp) => HealOp) => live((e) => ({ ...e, heals: e.heals.map((h) => (h.id === id ? fn(h) : h)) }))
export const activeHeal = () => dev().edit.heals.find((h) => h.id === dev().activeHealId)
export function deleteHeal(id = dev().activeHealId) {
  if (!id || !dev().edit.heals.some((h) => h.id === id)) return false
  live((e) => ({ ...e, heals: e.heals.filter((h) => h.id !== id) }))
  dev().commit('Delete heal'); dev().set({ activeHealId: null })
  return true
}
/** Ask for a different automatic source. */
export function rerollHeal(id = dev().activeHealId) {
  if (!id) return
  mapHeal(id, (h) => ({ ...h, seed: h.seed + 1, source: null }))
  dev().commit('New heal source')
}
export function clearHeals(only?: 'auto') {
  const n = dev().edit.heals.length
  live((e) => ({ ...e, heals: only ? e.heals.filter((h) => h.origin !== 'auto') : [] }))
  dev().commit(only ? 'Remove found spots' : 'Remove all heals'); dev().set({ activeHealId: null })
  toast.show(`Removed ${n - dev().edit.heals.length} heals`, undefined, { label: 'Undo', run: () => dev().undo() })
}
export const centreOf = (h: HealOp): Pt => (h.shape.type === 'spot' ? [h.shape.x, h.shape.y] : (h.shape.pts[Math.floor(h.shape.pts.length / 2)] as Pt))
export const moveOp = (h: HealOp, dx: number, dy: number): HealOp =>
  h.shape.type === 'spot' ? { ...h, shape: { ...h.shape, x: h.shape.x + dx, y: h.shape.y + dy } } : { ...h, shape: { ...h.shape, pts: h.shape.pts.map(([x, y]) => [x + dx, y + dy] as Pt) } }

// ------------------------------------------------------------ find blemishes
/** One search at full sensitivity; every spot says from which setting on it counts, so the slider only filters. */
export const passes = (s: BlemishCandidate, sensitivity: number) => s.minSensitivity <= sensitivity
export const chosen = () => { const b = ui().blemish; return (b.spots ?? []).filter((s, i) => passes(s, b.sensitivity) && !b.excluded.has(i)) }

let ctl: AbortController | null = null
export async function findBlemishes() {
  const id = dev().photoId
  if (!id) return
  ctl?.abort(); ctl = new AbortController()
  const { signal } = ctl, b = ui().blemish
  ui().patch('blemish', { busy: true, error: null, spots: null, excluded: new Set(), drawing: false })
  dev().set({ activeHealId: null })
  try {
    const { width, height } = dev().info!, L = Math.max(width, height)
    const near = (s: { x: number; y: number }, d: { x: number; y: number; r: number }) => Math.hypot(((d.x - s.x) * width) / L, ((d.y - s.y) * height) / L) < d.r
    // places that are already healed are not offered again
    const healed = dev().edit.heals.flatMap((h) => (h.shape.type === 'spot' ? [h.shape] : []))
    const { spots } = await api.detectBlemishes(id, { scope: b.scope, sensitivity: 100, ...(b.region ? { region: b.region } : {}) }, signal)
    if (signal.aborted || dev().photoId !== id) return
    ui().patch('blemish', { spots: spots.filter((s) => !healed.some((d) => near(s, d))), busy: false })
  } catch (e) { if (!signal.aborted) ui().patch('blemish', { busy: false, error: (e as Error).message }) }
}
export function cancelFind() { ctl?.abort(); ui().patch('blemish', { busy: false, spots: null, excluded: new Set() }) }
export function eraseFound() {
  const list = chosen()
  if (!list.length) return
  const ops = list.map((s) => makeOp({ type: 'spot', x: s.x, y: s.y, r: s.r * 1.15 }, { mode: 'heal', origin: 'auto', feather: 0.35, opacity: 1 }))
  live((e) => ({ ...e, heals: [...e.heals, ...ops] }))
  ctl?.abort()
  dev().commit(`Erase ${ops.length} ${ops.length === 1 ? 'spot' : 'spots'}`)
  ui().patch('blemish', { spots: null, excluded: new Set() })
}
useDevelop.subscribe((a, b) => { if (a.photoId !== b.photoId) { ctl?.abort(); ui().patch('blemish', { spots: null, excluded: new Set(), region: null, drawing: false, busy: false, error: null }); ui().set({ hideHeals: false, applied: null, preview: null, crop: null }) } })
