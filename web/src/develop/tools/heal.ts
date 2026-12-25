/** Heal operations and the blemish finder. */
import { api } from '../../api/client'
import { useDevelop } from '../../state/develop'
import type { HealOp } from '../../types/edits'
import { uid } from '../../types/edits'
import type { BlemishCandidate } from '../../types/models'
import { toast } from '../../ui/toast'
import { dev, live, ui } from '../actions'
import type { Pt } from '../geometry'
import type { FoundSpot } from '../ui'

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
/**
 * The finder applies stricter rules at lower sensitivity, so a score alone does not say when a spot should appear.
 * One pass at 50 gives the default answer, a second at 100 adds the fainter ones behind it, and every spot gets the
 * sensitivity at which it shows. The slider then filters without asking again. The two curves follow how many spots
 * the finder itself returns between those points.
 */
export const passes = (s: FoundSpot, sensitivity: number) => s.at <= sensitivity
const byScore = (a: BlemishCandidate, b: BlemishCandidate) => b.score - a.score
const clear = (l: BlemishCandidate[]): FoundSpot[] => [...l].sort(byScore).map((s, i) => ({ ...s, at: Math.max(0, (i / l.length - 0.4) / 0.6) * 50 }))
const faint = (l: BlemishCandidate[]): FoundSpot[] => [...l].sort(byScore).map((s, i) => ({ ...s, at: 50 + 50 * Math.sqrt((i + 1) / l.length) }))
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
    const look = async (sensitivity: number) => (await api.detectBlemishes(id, { scope: b.scope, sensitivity, ...(b.region ? { region: b.region } : {}) }, signal)).spots.filter((s) => !healed.some((d) => near(s, d)))
    const stale = () => signal.aborted || dev().photoId !== id
    const first = await look(50)
    if (stale()) return
    ui().patch('blemish', { spots: clear(first), busy: false, more: true })
    const extra = (await look(100)).filter((s) => !first.some((d) => near(s, d) || near(d, s)))
    // appended, so the spots already skipped keep their place
    if (!stale()) ui().patch('blemish', { spots: [...(ui().blemish.spots ?? []), ...faint(extra)], more: false })
  } catch (e) { if (!signal.aborted) ui().patch('blemish', { busy: false, more: false, error: (e as Error).message }) }
}
export function cancelFind() { ctl?.abort(); ui().patch('blemish', { busy: false, more: false, spots: null, excluded: new Set() }) }
export function eraseFound() {
  const list = chosen()
  if (!list.length) return
  const ops = list.map((s) => makeOp({ type: 'spot', x: s.x, y: s.y, r: s.r * 1.15 }, { mode: 'heal', origin: 'auto', feather: 0.35, opacity: 1 }))
  live((e) => ({ ...e, heals: [...e.heals, ...ops] }))
  ctl?.abort()
  dev().commit(`Erase ${ops.length} ${ops.length === 1 ? 'spot' : 'spots'}`)
  ui().patch('blemish', { spots: null, more: false, excluded: new Set() })
}
useDevelop.subscribe((a, b) => { if (a.photoId !== b.photoId) { ctl?.abort(); ui().patch('blemish', { spots: null, excluded: new Set(), region: null, drawing: false, busy: false, more: false, error: null }); ui().set({ hideHeals: false, applied: null, preview: null, crop: null }) } })
