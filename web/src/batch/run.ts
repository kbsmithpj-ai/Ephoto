/** Runs recipes / sync / paste as background jobs with progress, a summary toast and undo. */
import { api } from '../api/client'
import { BUILTIN_PRESETS } from '../presets'
import { BUILTIN_RECIPES, describeStep, restoreEdits, runRecipe, syncEdits, type RecipeProgress } from '../recipes'
import { renderPool } from '../services/renderPool'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import type { Preset, Recipe, RecipeStep } from '../types/models'
import { normalizeEdit, uid, type EditParams, type SectionKey } from '../types/edits'
import { toast } from '../ui/toast'
import { create } from 'zustand'
import { pushUndo, putJob } from '../shell/session'

export const nPhotos = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'photo' : 'photos'}`
export const nameOf = (id: string) => useLibrary.getState().photos.get(id)?.fileName ?? 'Photo'

// ---- saved presets + recipes, shared by the dialogs and the quick develop panel
export const useStyles = create<{ recipes: Recipe[]; presets: Preset[]; loaded: boolean }>(() => ({ recipes: BUILTIN_RECIPES, presets: BUILTIN_PRESETS, loaded: false }))
export async function loadStyles() {
  try {
    const [r, p] = await Promise.all([api.recipes(), api.presets()])
    useStyles.setState({ recipes: [...r.filter((x) => !x.builtin), ...BUILTIN_RECIPES], presets: [...BUILTIN_PRESETS, ...p], loaded: true })
  } catch { /* the connection banner already says why */ }
}

export const stepText = (s: RecipeStep) => describeStep(s, s.type === 'preset' ? useStyles.getState().presets.find((p) => p.id === s.presetId)?.name : undefined)

/** current edit of a photo: the live one when it is open in Develop, else the saved one */
export async function currentEdit(id: string): Promise<EditParams> {
  const d = useDevelop.getState()
  if (d.photoId === id && d.info) return d.edit
  return normalizeEdit((await api.getEdit(id)).edit)
}

export async function runRecipeJob(recipe: Recipe, ids: string[], title = recipe.name): Promise<RecipeProgress | null> {
  const id = 'recipe-' + uid()
  let cancelled = false
  try {
    const run = runRecipe(recipe, ids, (p) => putJob({ id, done: p.done, total: p.total, message: p.current, errors: p.errors.map((e) => ({ name: nameOf(e.id), message: e.message })) }))
    putJob({ id, kind: 'recipe', title, total: ids.length, cancel: () => { cancelled = true; run.cancel() } })
    const r = await run.promise
    const undoOnce = pushUndo(title, () => run.undo())
    const ok = Math.max(0, r.done - r.errors.length)
    const out = r.outputs.at(-1)
    putJob({ id, state: cancelled ? 'cancelled' : r.errors.length && !ok ? 'error' : 'done', done: r.done, total: r.total, cancel: undefined,
      message: cancelled ? `Stopped after ${nPhotos(r.done)}` : r.errors.length ? `${ok} done, ${r.errors.length} failed` : `Applied to ${nPhotos(ok)}`,
      errors: r.errors.map((e) => ({ name: nameOf(e.id), message: e.message })),
      action: out ? { label: 'Show in folder', run: () => void api.revealPath(out).catch((e) => toast.error('Couldn’t open the folder', e.message)) } : undefined })
    if (ok || cancelled) toast.success(cancelled ? `Stopped. ${title} is on ${nPhotos(ok)}` : `${title} applied to ${nPhotos(ok)}`,
      r.errors.length ? `${nPhotos(r.errors.length)} couldn’t be edited. Open the activity list to see which.` : undefined, { label: 'Undo', run: undoOnce })
    else toast.error(`${title} wasn’t applied`, r.errors[0]?.message ?? 'No photo was changed.')
    return r
  } catch (e) {
    putJob({ id, kind: 'recipe', title, state: 'error', message: (e as Error).message, cancel: undefined })
    toast.error(`${title} wasn’t applied`, (e as Error).message)
    return null
  }
}

/** one preset on many photos, through the recipe runner so it gets progress + undo */
export const applyPresetTo = (p: Preset, ids: string[], amount = 100) =>
  runRecipeJob({ id: 'preset-' + p.id, name: p.name, description: '', builtin: false, base: 'onTop', steps: [{ type: 'preset', presetId: p.id, amount }] }, ids)

export async function syncJob(ids: string[], from: EditParams, keys: SectionKey[], label: string, fromSize?: { width: number; height: number }) {
  if (!ids.length || !keys.length) return
  try {
    const { undo } = await syncEdits(ids, from, keys, fromSize)
    toast.success(`${label} ${nPhotos(ids.length)}`, undefined, { label: 'Undo', run: pushUndo('pasting settings', undo) })
  } catch (e) { toast.error('Settings weren’t copied', (e as Error).message) }
}

export async function copySettings(id: string, sections: SectionKey[]) {
  try {
    const edit = structuredClone(await currentEdit(id))
    useDevelop.setState({ clipboard: { edit, sections, fromName: nameOf(id), size: useLibrary.getState().photos.get(id) } })
    toast.show(`Settings copied from ${nameOf(id)}`)
  } catch (e) { toast.error('Couldn’t copy settings', (e as Error).message) }
}
export function pasteToSelection(ids?: string[]) {
  const c = useDevelop.getState().clipboard, t = ids ?? useLibrary.getState().targets()
  if (!c) return void toast.show('Nothing copied yet', 'Copy settings from an edited photo first.')
  if (!t.length) return void toast.show('Select the photos to paste onto')
  return syncJob(t, c.edit, c.sections, 'Settings pasted to', c.size)
}

export async function resetEdits(ids: string[]) {
  try {
    await useDevelop.getState().flush()
    const before = await api.getEdits(ids)
    const put = async (m: Record<string, EditParams | null>, why: string) => {
      useLibrary.getState().upsert(await api.putEdits(m))
      for (const [id, e] of Object.entries(m)) { const n = normalizeEdit(e); useDevelop.getState().replaceEdit(id, n, why); renderPool.thumb(id, n) }
    }
    const had = ids.filter((id) => before[id])
    if (!had.length) return void toast.show('Nothing to reset', 'No edits on the selected photos.')
    await put(Object.fromEntries(had.map((id) => [id, null])), 'Remove edits')
    toast.success(`Edits removed from ${nPhotos(had.length)}`, undefined, { label: 'Undo', run: pushUndo('reset', () => restoreEdits(Object.fromEntries(had.map((id) => [id, null])), before, 'Undo remove edits')) })
  } catch (e) { toast.error('Couldn’t reset', (e as Error).message) }
}
