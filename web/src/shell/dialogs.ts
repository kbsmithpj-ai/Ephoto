/** One place to open any dialog. Safe to call from any view; `ids` defaults to the current selection. */
import { create } from 'zustand'
import { lib } from '../state/library'
import type { Photo } from '../types/models'
import type { BlemishChoice } from '../batch/run'
import { toast } from '../ui/toast'

export type DialogState =
  | { kind: 'batch'; ids: string[]; /** open straight in the recipe editor */ start?: 'new' | 'fromPhoto' }
  | { kind: 'blemish'; ids: string[]; /** settings to begin with, else the last ones used */ start?: BlemishChoice }
  | { kind: 'sync'; ids: string[]; /** 'copy' only fills the clipboard */ mode: 'sync' | 'copy' }
  | { kind: 'export'; ids: string[] }
  | { kind: 'import' }
  | { kind: 'drop'; files: File[] }
  | { kind: 'shortcuts' }
  | { kind: 'settings' }
  | { kind: 'remove'; ids: string[] }
  | { kind: 'locate'; photo: Photo }

export const useDialogs = create<{ open: DialogState | null }>(() => ({ open: null }))
export const openDialog = (open: DialogState) => useDialogs.setState({ open })
export const closeDialog = () => useDialogs.setState({ open: null })

/** an opener that needs photos: those given, else the selection */
const forPhotos = (verb: string, open: (ids: string[]) => void) => (given?: string[]) => {
  const ids = given?.length ? given : lib().targets()
  if (ids.length) open(ids); else toast.show(`Select one or more photos to ${verb}`)
}

/** Recipe picker: apply a batch edit recipe to a group of photos. */
export const openBatch = (ids?: string[]) => openDialog({ kind: 'batch', ids: ids?.length ? ids : lib().targets() })
/** Find and heal blemishes on every photo in `ids`. */
export const openBlemish = (ids?: string[], start?: BlemishChoice) => forPhotos('remove blemishes from', (list) => openDialog({ kind: 'blemish', ids: list, start }))(ids)
/** Recipe editor pre-filled from this photo's edit. */
export const openRecipeFromPhoto = (id: string) => openDialog({ kind: 'batch', ids: [id], start: 'fromPhoto' })
/** Copy the active photo's settings to the other photos in `ids`. */
export const openSync = forPhotos('sync', (ids) => {
  if (ids.length < 2) toast.show('Select at least two photos to sync', 'The highlighted photo is the source; its settings go to the others.')
  else openDialog({ kind: 'sync', ids, mode: 'sync' })
})
/** Choose which settings to copy from this photo, or from the active one. */
export const openCopySettings = (id?: string) => forPhotos('copy settings from', (ids) => openDialog({ kind: 'sync', ids, mode: 'copy' }))(id ? [id] : [])
export const openExport = forPhotos('export', (ids) => openDialog({ kind: 'export', ids }))
export const openImport = () => openDialog({ kind: 'import' })
/** Photos dropped on the window: ask which folder they go into. More of them dropped meanwhile join in. */
export const openDrop = (files: File[]) => { const d = useDialogs.getState().open; openDialog({ kind: 'drop', files: d?.kind === 'drop' ? [...d.files, ...files] : files }) }
export const openShortcuts = () => openDialog({ kind: 'shortcuts' })
export const openSettings = () => openDialog({ kind: 'settings' })
/** Point a moved or renamed original at its new place. */
export const openLocate = (photo: Photo) => openDialog({ kind: 'locate', photo })
/** Confirm, then remove from the catalog (optionally moving originals to the OS trash). */
export const openRemove = forPhotos('remove', (ids) => openDialog({ kind: 'remove', ids }))
