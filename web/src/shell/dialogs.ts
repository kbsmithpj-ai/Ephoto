/** One place to open any dialog. Safe to call from any view; `ids` defaults to the current selection. */
import { create } from 'zustand'
import { useLibrary } from '../state/library'
import { toast } from '../ui/toast'

export type DialogState =
  | { kind: 'batch'; ids: string[]; /** open straight in the recipe editor */ edit?: 'new' | 'fromPhoto' }
  | { kind: 'sync'; ids: string[]; /** 'copy' only fills the clipboard */ mode: 'sync' | 'copy' }
  | { kind: 'export'; ids: string[] }
  | { kind: 'import' }
  | { kind: 'shortcuts' }
  | { kind: 'settings' }
  | { kind: 'remove'; ids: string[] }
  | { kind: 'locate'; id: string }

export const useDialogs = create<{ open: DialogState | null }>(() => ({ open: null }))
export const openDialog = (open: DialogState) => useDialogs.setState({ open })
export const closeDialog = () => useDialogs.setState({ open: null })

const pick = (ids: string[] | undefined, verb: string): string[] | null => {
  const t = ids?.length ? ids : useLibrary.getState().targets()
  if (t.length) return t
  toast.show(`Select one or more photos to ${verb}`)
  return null
}

/** Recipe picker: apply a batch edit recipe to a group of photos. */
export function openBatch(ids?: string[]) { openDialog({ kind: 'batch', ids: ids?.length ? ids : useLibrary.getState().targets() }) }
/** Recipe editor pre-filled from the active photo's edit. */
export function openRecipeFromPhoto(id?: string) { const t = pick(id ? [id] : undefined, 'make a recipe from'); if (t) openDialog({ kind: 'batch', ids: t, edit: 'fromPhoto' }) }
/** Copy the active photo's settings to the other photos in `ids`. */
export function openSync(ids?: string[]) {
  const t = pick(ids, 'sync'); if (!t) return
  if (t.length < 2) return void toast.show('Select at least two photos to sync', 'The highlighted photo is the source; its settings go to the others.')
  openDialog({ kind: 'sync', ids: t, mode: 'sync' })
}
/** Choose which settings to copy from the active photo. */
export function openCopySettings(id?: string) { const t = pick(id ? [id] : undefined, 'copy settings from'); if (t) openDialog({ kind: 'sync', ids: t, mode: 'copy' }) }
export function openExport(ids?: string[]) { const t = pick(ids, 'export'); if (t) openDialog({ kind: 'export', ids: t }) }
export function openImport() { openDialog({ kind: 'import' }) }
export function openShortcuts() { openDialog({ kind: 'shortcuts' }) }
export function openSettings() { openDialog({ kind: 'settings' }) }
/** Point a moved or renamed original at its new place. */
export function openLocate(id: string) { openDialog({ kind: 'locate', id }) }
/** Confirm, then remove from the catalog (optionally moving originals to the OS trash). */
export function openRemove(ids?: string[]) { const t = pick(ids, 'remove'); if (t) openDialog({ kind: 'remove', ids: t }) }
