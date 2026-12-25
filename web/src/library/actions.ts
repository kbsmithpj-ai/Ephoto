/** Library actions with undo and culling behaviour. UI code calls these, not the store, for anything that changes photos. */
import { api } from '../api/client'
import type { ColorLabel, Flag, Photo } from '../types/models'
import { useLibrary } from '../state/library'
import { toast } from '../ui/toast'
import { pushUndo, saveSettings, useSession } from '../shell/session'
import { nPhotos } from '../batch/run'
import { create } from 'zustand'

type MetaPatch = Parameters<typeof api.patchPhotos>[1]
const lib = () => useLibrary.getState()

/** brief on-photo confirmation while culling */
export const useHud = create<{ text: string; n: number }>(() => ({ text: '', n: 0 }))
const hud = (text: string) => useHud.setState((s) => ({ text, n: s.n + 1 }))

/** metadata change + undo entry */
export function setMeta(patch: MetaPatch, ids: string[] = lib().targets(), label = 'change'): Promise<void> {
  const before = ids.map((id) => lib().photos.get(id)!).filter(Boolean)
  if (!before.length) return Promise.resolve()
  const fields = Object.keys(patch).map((k) => (k === 'addKeywords' || k === 'removeKeywords' ? 'keywords' : k)) as (keyof Photo)[]
  pushUndo(label, async () => {
    const groups = new Map<string, { set: MetaPatch; ids: string[] }>()
    for (const p of before) {
      const set = Object.fromEntries(fields.map((f) => [f, p[f]])) as MetaPatch, k = JSON.stringify(set)
      const g = groups.get(k); g ? g.ids.push(p.id) : groups.set(k, { set, ids: [p.id] })
    }
    for (const g of groups.values()) await lib().setMeta(g.set, g.ids)
  })
  return lib().setMeta(patch, ids)
}

/** apply a culling change, then keep the cursor sensible: stay, advance, or take the place of a photo the filter just hid */
function cull(patch: MetaPatch, ids: string[] | undefined, label: string) {
  const s = lib(), t = ids ?? s.targets()
  if (!t.length) return void toast.show('Select a photo first')
  const at = s.activeId ? s.visible.indexOf(s.activeId) : -1
  const single = t.length === 1 && t[0] === s.activeId
  void setMeta(patch, t, label)
  hud(label)
  const now = lib()
  if (at < 0 || !now.visible.length) return
  if (!now.visible.includes(now.activeId!)) { const id = now.visible[Math.min(at, now.visible.length - 1)]; now.setSelection([id], id) }
  else if (single && useSession.getState().settings.autoAdvance && now.view !== 'compare') now.step(1)
}
const FLAG_TEXT = { pick: 'Picked', reject: 'Rejected' } as const
export function flag(f: Flag, ids?: string[], toggle = true) {
  const t = ids ?? lib().targets()
  const off = f === null || (toggle && t.length > 0 && t.every((id) => lib().photos.get(id)?.flag === f))
  cull({ flag: off ? null : f }, t, off ? 'Flag removed' : FLAG_TEXT[f!])
}
export const rate = (n: number, ids?: string[]) => cull({ rating: n }, ids, n ? `${n} ${n === 1 ? 'star' : 'stars'}` : 'Rating removed')
export function label(l: ColorLabel, ids?: string[]) {
  const t = ids ?? lib().targets()
  const off = l === null || (t.length > 0 && t.every((id) => lib().photos.get(id)?.label === l))
  cull({ label: off ? null : l }, t, off ? 'Label removed' : `${l![0].toUpperCase()}${l!.slice(1)} label`)
}

export function toggleAutoAdvance() {
  const on = !useSession.getState().settings.autoAdvance
  void saveSettings({ autoAdvance: on })
  toast.show(on ? 'Auto-advance is on' : 'Auto-advance is off', on ? 'Flagging, rating or labeling a photo moves to the next one.' : undefined)
}

export async function virtualCopy(ids: string[] = lib().targets()) {
  try {
    const made: Photo[] = []
    for (const id of ids) made.push(await api.virtualCopy(id))
    lib().upsert(made); lib().setSelection(made.map((p) => p.id))
    toast.success(made.length === 1 ? 'Virtual copy made' : `${made.length} virtual copies made`, 'A copy has its own edit and shares the original file.')
  } catch (e) { toast.error('Couldn’t make a virtual copy', (e as Error).message) }
}
export const reveal = (id: string) => void api.reveal(id).catch((e) => toast.error('Couldn’t show the file', (e as Error).message))

export async function removePhotos(ids: string[], deleteFiles: boolean) {
  const s = lib(), at = s.activeId ? s.visible.indexOf(s.activeId) : 0
  try {
    await api.removePhotos(ids, deleteFiles)
    lib().drop(ids)
    const v = lib().visible
    if (v.length) { const id = v[Math.min(Math.max(at - (ids.length > 1 ? ids.length - 1 : 0), 0), v.length - 1)]; lib().setSelection([id], id) }
    toast.success(deleteFiles ? `${nPhotos(ids.length)} moved to the trash` : `${nPhotos(ids.length)} removed from Ephoto`, deleteFiles ? undefined : 'The original files are still where they were.')
  } catch (e) { toast.error('Couldn’t remove', (e as Error).message) }
}

// ---- collections
const putCollection = (c: import('../types/models').Collection) =>
  useLibrary.setState((s) => ({ collections: s.collections.some((x) => x.id === c.id) ? s.collections.map((x) => (x.id === c.id ? c : x)) : [...s.collections, c] }))
/** a changed collection can change what is on screen: re-run the current source */
const refreshSource = () => { const s = lib(); const p = s.photos.values().next().value; if (s.source.kind === 'collection' && p) s.upsert([p]) }

export async function saveCollection(c: Parameters<typeof api.saveCollection>[0]) {
  try { const r = await api.saveCollection(c); putCollection(r); refreshSource(); return r } catch (e) { toast.error('Couldn’t save the collection', (e as Error).message); return null }
}
export async function addToCollection(id: string, ids: string[]) {
  const c = lib().collections.find((x) => x.id === id); if (!c) return
  const fresh = ids.filter((x) => !c.photoIds.includes(x))
  if (!fresh.length) return void toast.show(`Already in ${c.name}`)
  try {
    putCollection(await api.collectionPhotos(id, fresh, [])); refreshSource()
    const undo = pushUndo(`adding to ${c.name}`, async () => { putCollection(await api.collectionPhotos(id, [], fresh)); refreshSource() })
    toast.success(`${nPhotos(fresh.length)} added to ${c.name}`, undefined, { label: 'Undo', run: undo })
  } catch (e) { toast.error(`Couldn’t add to ${c.name}`, (e as Error).message) }
}
export async function removeFromCollection(id: string, ids: string[]) {
  const c = lib().collections.find((x) => x.id === id); if (!c) return
  try {
    putCollection(await api.collectionPhotos(id, [], ids)); refreshSource()
    const undo = pushUndo(`removing from ${c.name}`, async () => { putCollection(await api.collectionPhotos(id, ids, [])); refreshSource() })
    toast.show(`${nPhotos(ids.length)} removed from ${c.name}`, undefined, { label: 'Undo', run: undo })
  } catch (e) { toast.error(`Couldn’t change ${c.name}`, (e as Error).message) }
}
export async function deleteCollection(id: string) {
  const c = lib().collections.find((x) => x.id === id); if (!c) return
  try {
    await api.deleteCollection(id)
    useLibrary.setState((s) => ({ collections: s.collections.filter((x) => x.id !== id) }))
    const src = lib().source; if (src.kind === 'collection' && src.id === id) lib().setSource({ kind: 'all' })
    const undo = pushUndo(`deleting ${c.name}`, async () => { const n = await api.saveCollection({ name: c.name, kind: c.kind, rules: c.rules, photoIds: c.photoIds }); putCollection(n) })
    toast.show(`${c.name} deleted`, 'The photos stay in your library.', { label: 'Undo', run: undo })
  } catch (e) { toast.error(`Couldn’t delete ${c.name}`, (e as Error).message) }
}
