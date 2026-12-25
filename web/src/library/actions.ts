/** Library actions with undo and culling behaviour. UI code calls these, not the store, for anything that changes photos. */
import { api } from '../api/client'
import type { Collection, ColorLabel, Flag, Photo } from '../types/models'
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
/** the same key takes a mark off again */
const allHave = (ids: string[], k: 'flag' | 'label', v: string) => ids.length > 0 && ids.every((id) => lib().photos.get(id)?.[k] === v)
export function flag(f: Flag, ids?: string[], toggle = true) {
  const t = ids ?? lib().targets(), off = f === null || (toggle && allHave(t, 'flag', f))
  cull({ flag: off ? null : f }, t, off ? 'Flag removed' : f === 'pick' ? 'Picked' : 'Rejected')
}
export const rate = (n: number, ids?: string[]) => cull({ rating: n }, ids, n ? `${n} ${n === 1 ? 'star' : 'stars'}` : 'Rating removed')
export function label(l: ColorLabel, ids?: string[]) {
  const t = ids ?? lib().targets(), off = l === null || allHave(t, 'label', l)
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
  } catch (e) { toast.error('Couldn’t make a virtual copy', e) }
}
export const reveal = (id: string) => void api.reveal(id).catch((e) => toast.error('Couldn’t show the file', e))

export async function removePhotos(ids: string[], deleteFiles: boolean) {
  const s = lib(), at = s.activeId ? s.visible.indexOf(s.activeId) : 0
  try {
    await api.removePhotos(ids, deleteFiles)
    lib().drop(ids)
    const v = lib().visible
    if (v.length) { const id = v[Math.min(Math.max(at - (ids.length > 1 ? ids.length - 1 : 0), 0), v.length - 1)]; lib().setSelection([id], id) }
    toast.success(deleteFiles ? `${nPhotos(ids.length)} moved to the trash` : `${nPhotos(ids.length)} removed from Ephoto`, deleteFiles ? undefined : 'The original files are still where they were.')
  } catch (e) { toast.error('Couldn’t remove', e) }
}

// ---- collections
const collection = (id: string) => lib().collections.find((x) => x.id === id)
function putCollection(c: Collection) {
  useLibrary.setState((s) => ({ collections: s.collections.some((x) => x.id === c.id) ? s.collections.map((x) => (x.id === c.id ? c : x)) : [...s.collections, c] }))
  // a changed collection can change what is on screen: re-run the current source
  const { photos, source, upsert } = lib()
  if (source.kind === 'collection') upsert([...photos.values()].slice(0, 1))
}
const change = async (id: string, add: string[], remove: string[]) => putCollection(await api.collectionPhotos(id, add, remove))

export async function saveCollection(c: Parameters<typeof api.saveCollection>[0]) {
  try { const r = await api.saveCollection(c); putCollection(r); return r } catch (e) { toast.error('Couldn’t save the collection', e); return null }
}
export async function addToCollection(id: string, ids: string[]) {
  const c = collection(id); if (!c) return
  const fresh = ids.filter((x) => !c.photoIds.includes(x))
  if (!fresh.length) return void toast.show(`Already in ${c.name}`)
  try {
    await change(id, fresh, [])
    toast.success(`${nPhotos(fresh.length)} added to ${c.name}`, undefined, { label: 'Undo', run: pushUndo(`adding to ${c.name}`, () => change(id, [], fresh)) })
  } catch (e) { toast.error(`Couldn’t add to ${c.name}`, e) }
}
export async function removeFromCollection(id: string, ids: string[]) {
  const c = collection(id); if (!c) return
  try {
    await change(id, [], ids)
    toast.show(`${nPhotos(ids.length)} removed from ${c.name}`, undefined, { label: 'Undo', run: pushUndo(`removing from ${c.name}`, () => change(id, ids, [])) })
  } catch (e) { toast.error(`Couldn’t change ${c.name}`, e) }
}
export async function deleteCollection(id: string) {
  const c = collection(id); if (!c) return
  try {
    await api.deleteCollection(id)
    useLibrary.setState((s) => ({ collections: s.collections.filter((x) => x.id !== id) }))
    const src = lib().source; if (src.kind === 'collection' && src.id === id) lib().setSource({ kind: 'all' })
    const { name, kind, rules, photoIds } = c
    toast.show(`${name} deleted`, 'The photos stay in your library.', { label: 'Undo', run: pushUndo(`deleting ${name}`, async () => putCollection(await api.saveCollection({ name, kind, rules, photoIds }))) })
  } catch (e) { toast.error(`Couldn’t delete ${c.name}`, e) }
}
