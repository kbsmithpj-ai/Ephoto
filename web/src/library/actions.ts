/** Library actions with undo and culling behaviour. UI code calls these, not the store, for anything that changes photos. */
import { api } from '../api/client'
import type { Collection, ColorLabel, Flag, Photo } from '../types/models'
import { lib, useLibrary } from '../state/library'
import { toast } from '../ui/toast'
import { pushUndo, saveSettings, useSession } from '../shell/session'
import { nPhotos } from '../batch/run'
import { capital, counted } from './format'
import { create } from 'zustand'

type MetaPatch = Parameters<typeof api.patchPhotos>[1]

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
  const at = s.visible.indexOf(s.activeId!)
  const single = t.length === 1 && t[0] === s.activeId
  void setMeta(patch, t, label)
  hud(label)
  const now = lib()
  if (at < 0 || !now.visible.length) return
  if (!now.visible.includes(now.activeId!)) now.select(now.visible[Math.min(at, now.visible.length - 1)])
  else if (single && useSession.getState().settings.autoAdvance && now.view !== 'compare') now.step(1)
}
/** the same key takes a mark off again */
const allHave = (ids: string[], k: 'flag' | 'label', v: string) => ids.length > 0 && ids.every((id) => lib().photos.get(id)?.[k] === v)
export function flag(f: Flag, ids?: string[], toggle = true) {
  const t = ids ?? lib().targets(), off = f === null || (toggle && allHave(t, 'flag', f))
  cull({ flag: off ? null : f }, t, off ? 'Flag removed' : f === 'pick' ? 'Picked' : 'Rejected')
}
export const rate = (n: number, ids?: string[]) => cull({ rating: n }, ids, n ? counted(n, 'star') : 'Rating removed')
export function label(l: ColorLabel, ids?: string[]) {
  const t = ids ?? lib().targets(), off = l === null || allHave(t, 'label', l)
  cull({ label: off ? null : l }, t, off ? 'Label removed' : `${capital(l!)} label`)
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
    if (v.length) lib().select(v[Math.min(Math.max(at - ids.length + 1, 0), v.length - 1)])
    toast.success(deleteFiles ? `${nPhotos(ids.length)} moved to the trash` : `${nPhotos(ids.length)} removed from Ephoto`, deleteFiles ? undefined : 'The original files are still where they were.')
  } catch (e) { toast.error('Couldn’t remove', e) }
}

// ---- collections
function putCollection(c: Collection) {
  useLibrary.setState((s) => ({ collections: s.collections.some((x) => x.id === c.id) ? s.collections.map((x) => (x.id === c.id ? c : x)) : [...s.collections, c] }))
  // a changed collection can change what is on screen: re-run the current source
  const { photos, source, upsert } = lib()
  if (source.kind === 'collection') upsert([...photos.values()].slice(0, 1))
}
export async function saveCollection(c: Parameters<typeof api.saveCollection>[0]) {
  try { const r = await api.saveCollection(c); putCollection(r); return r } catch (e) { toast.error('Couldn’t save the collection', e); return null }
}
const change = async (id: string, add: string[], remove: string[]) => putCollection(await api.collectionPhotos(id, add, remove))
/** something to do with a collection, if it is still there; `verb` tells what it was when it fails */
const forCollection = <A extends unknown[]>(verb: string, work: (c: Collection, ...a: A) => Promise<void>) => async (id: string, ...a: A) => {
  const c = lib().collections.find((x) => x.id === id)
  if (c) try { await work(c, ...a) } catch (e) { toast.error(`Couldn’t ${verb} ${c.name}`, e) }
}
export const addToCollection = forCollection('add to', async ({ id, name, photoIds }, ids: string[]) => {
  const fresh = ids.filter((x) => !photoIds.includes(x))
  if (!fresh.length) return void toast.show(`Already in ${name}`)
  await change(id, fresh, [])
  toast.success(`${nPhotos(fresh.length)} added to ${name}`, undefined, { label: 'Undo', run: pushUndo(`adding to ${name}`, () => change(id, [], fresh)) })
})
export const removeFromCollection = forCollection('change', async ({ id, name }, ids: string[]) => {
  await change(id, [], ids)
  toast.show(`${nPhotos(ids.length)} removed from ${name}`, undefined, { label: 'Undo', run: pushUndo(`removing from ${name}`, () => change(id, ids, [])) })
})
export const deleteCollection = forCollection('delete', async ({ id, name, kind, rules, photoIds }) => {
  await api.deleteCollection(id)
  useLibrary.setState((s) => ({ collections: s.collections.filter((x) => x.id !== id) }))
  const { source, setSource } = lib(); if (source.kind === 'collection' && source.id === id) setSource({ kind: 'all' })
  toast.show(`${name} deleted`, 'The photos stay in your library.', { label: 'Undo', run: pushUndo(`deleting ${name}`, async () => putCollection(await api.saveCollection({ name, kind, rules, photoIds }))) })
})
