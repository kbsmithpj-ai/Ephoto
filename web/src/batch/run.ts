/** Runs recipes / sync / paste as background jobs with progress, a summary toast and undo. */
import { api } from '../api/client'
import { BUILTIN_PRESETS } from '../presets'
import { BUILTIN_RECIPES, describeStep, putEdits, restoreEdits, runRecipe, syncEdits, type RecipeProgress } from '../recipes'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import type { Preset, Recipe, RecipeStep } from '../types/models'
import { normalizeEdit, SECTIONS, uid, type EditParams, type SectionKey } from '../types/edits'
import { toast } from '../ui/toast'
import { create } from 'zustand'
import { pushUndo, putJob, showFolder } from '../shell/session'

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
  const id = 'recipe-' + uid(), named = (p: RecipeProgress) => p.errors.map((e) => ({ name: nameOf(e.id), message: e.message }))
  let cancelled = false
  try {
    const run = runRecipe(recipe, ids, (p) => putJob({ id, done: p.done, total: p.total, message: p.current, errors: named(p) }))
    putJob({ id, kind: 'recipe', title, total: ids.length, cancel: () => { cancelled = true; run.cancel() } })
    const r = await run.promise
    const ok = Math.max(0, r.done - r.errors.length)
    const counts = Object.values(r.healed), spots = counts.reduce((a, b) => a + b, 0), onlySpots = recipe.steps.every((s) => s.type === 'blemish')
    const removed = `${spots.toLocaleString()} ${spots === 1 ? 'spot' : 'spots'} removed from ${nPhotos(counts.length)}`, clean = ok - counts.length
    const nothing = onlySpots && !spots
    const undoOnce = nothing ? undefined : pushUndo(title, () => run.undo())
    const out = r.outputs.at(-1)
    putJob({ id, state: cancelled ? 'cancelled' : r.errors.length && !ok ? 'error' : 'done', done: r.done, total: r.total, cancel: undefined,
      message: cancelled ? `Stopped after ${nPhotos(r.done)}` : r.errors.length ? `${ok} done, ${r.errors.length} failed` : nothing ? 'Nothing found' : onlySpots ? removed : `Applied to ${nPhotos(ok)}`,
      errors: named(r), action: out ? { label: 'Show in folder', run: () => showFolder(out) } : undefined })
    const failures = r.errors.length ? `${nPhotos(r.errors.length)} couldn’t be edited. Open the activity list to see which.` : ''
    if (nothing && ok && !cancelled) toast.show(`Nothing to remove in ${nPhotos(ok)}`, failures || 'Try a higher sensitivity to catch fainter spots.')
    else if (onlySpots && ok && !cancelled) toast.success(removed, [clean > 0 && `Nothing found in ${clean === 1 ? 'the other one' : `the other ${clean.toLocaleString()}`}.`, failures].filter(Boolean).join(' ') || undefined, undoOnce && { label: 'Undo', run: undoOnce })
    else if (ok || cancelled) toast.success(cancelled ? `Stopped. ${title} is on ${nPhotos(ok)}` : `${title} applied to ${nPhotos(ok)}`,
      [spots > 0 && `${removed}.`, failures].filter(Boolean).join(' ') || undefined, undoOnce && { label: 'Undo', run: undoOnce })
    else toast.error(`${title} wasn’t applied`, r.errors[0]?.message ?? 'No photo was changed.')
    return r
  } catch (e) {
    putJob({ id, kind: 'recipe', title, state: 'error', message: (e as Error).message, cancel: undefined })
    toast.error(`${title} wasn’t applied`, e)
    return null
  }
}

export type BlemishChoice = Pick<Extract<RecipeStep, { type: 'blemish' }>, 'scope' | 'sensitivity'>
/** find and heal blemishes on many photos, through the recipe runner so it gets progress + undo */
export const removeBlemishes = (ids: string[], choice: BlemishChoice) =>
  runRecipeJob({ id: 'blemishes', name: 'Remove blemishes', description: '', builtin: false, base: 'onTop', steps: [{ type: 'blemish', ...choice }] }, ids)

/** one preset on many photos, through the recipe runner so it gets progress + undo */
export const applyPresetTo = (p: Preset, ids: string[], amount = 100) =>
  runRecipeJob({ id: 'preset-' + p.id, name: p.name, description: '', builtin: false, base: 'onTop', steps: [{ type: 'preset', presetId: p.id, amount }] }, ids)

export async function syncJob(ids: string[], from: EditParams, keys: SectionKey[], label: string, fromSize?: { width: number; height: number }) {
  if (!ids.length || !keys.length) return
  try {
    const { undo } = await syncEdits(ids, from, keys, fromSize)
    toast.success(`${label} ${nPhotos(ids.length)}`, undefined, { label: 'Undo', run: pushUndo('pasting settings', undo) })
  } catch (e) { toast.error('Settings weren’t copied', e) }
}

/** the sections that are copied unless the person chooses others */
export const USUAL = SECTIONS.filter((s) => s.on).map((s) => s.key)
export async function copySettings(id: string, sections = USUAL) {
  try {
    const edit = structuredClone(await currentEdit(id))
    useDevelop.setState({ clipboard: { edit, sections, fromName: nameOf(id), size: useLibrary.getState().photos.get(id) } })
    toast.show(`Settings copied from ${nameOf(id)}`)
  } catch (e) { toast.error('Couldn’t copy settings', e) }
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
    const had = ids.filter((id) => before[id])
    if (!had.length) return void toast.show('Nothing to reset', 'No edits on the selected photos.')
    const none = Object.fromEntries(had.map((id) => [id, null]))
    await putEdits(none, 'Remove edits')
    toast.success(`Edits removed from ${nPhotos(had.length)}`, undefined, { label: 'Undo', run: pushUndo('reset', () => restoreEdits(none, before, 'Undo remove edits')) })
  } catch (e) { toast.error('Couldn’t reset', e) }
}
