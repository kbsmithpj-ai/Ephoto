import { create } from 'zustand'
import { api } from '../api/client'
import type { AiMask, PhotoInfo } from '../types/models'
import type { DeepPartial, EditParams, SectionKey } from '../types/edits'
import { copySections, defaultEdit, mergeEdit, normalizeEdit, SECTIONS } from '../types/edits'
import { useLibrary } from './library'
import { toast } from '../ui/toast'
import { renderPool } from '../services/renderPool'

export type Tool = 'none' | 'crop' | 'heal' | 'mask' | 'wbPicker'
export interface HistoryEntry { label: string; edit: EditParams; at: number }
export interface Clipboard { edit: EditParams; sections: SectionKey[]; fromName: string }

interface DevelopState {
  photoId: string | null
  info: PhotoInfo | null
  /** live value: changes on every slider tick */
  edit: EditParams
  history: HistoryEntry[]
  index: number
  tool: Tool
  activeMaskId: string | null
  activeHealId: string | null
  /** hold-to-compare / split */
  before: boolean
  compareSplit: number | null
  clipping: { shadows: boolean; highlights: boolean }
  clipboard: Clipboard | null
  loading: 'idle' | 'info' | 'error'
  error: string | null

  open(id: string): Promise<void>
  close(): void
  /**
   * Change the edit. During a drag pass commit:false on each tick then one commit:true (or call commit(label)).
   * updater gets a structured clone it may mutate, or return a partial to merge.
   */
  update(updater: DeepPartial<EditParams> | ((e: EditParams) => void), label: string, opts?: { commit?: boolean }): void
  commit(label: string): void
  undo(): void
  redo(): void
  goto(index: number): void
  resetAll(): void
  resetSection(k: SectionKey): void
  setTool(t: Tool): void
  copy(sections?: SectionKey[]): void
  paste(): void
  /** write immediately (navigation / export) */
  flush(): Promise<void>
  /** batch work just saved a new edit for this photo: show it here and drop any pending autosave of the old one. No-op for other photos */
  replaceEdit(id: string, edit: EditParams, label: string): void
  set(p: Partial<Pick<DevelopState, 'activeMaskId' | 'activeHealId' | 'before' | 'compareSplit' | 'clipping'>>): void
}

let timer: ReturnType<typeof setTimeout> | undefined
/** unsaved edits by photo id: a failed save must survive moving on to the next photo */
const dirty = new Map<string, EditParams>()
let openToken = 0

const isDefault = (e: EditParams) => JSON.stringify(e) === JSON.stringify(defaultEdit())

export const useDevelop = create<DevelopState>((set, get) => {
  const save = () => {
    const { photoId, info, edit } = get()
    if (!photoId || !info) return // `edit` only belongs to photoId once info has arrived
    dirty.set(photoId, edit)
    clearTimeout(timer)
    timer = setTimeout(() => void get().flush(), 120) // short: this only runs on release, and saving is cheap
  }
  const push = (label: string) => {
    const { history, index, edit, info } = get()
    if (!info) return
    if (history[index] && JSON.stringify(history[index].edit) === JSON.stringify(edit)) return
    const h = [...history.slice(0, index + 1), { label, edit, at: Date.now() }].slice(-200)
    set({ history: h, index: h.length - 1 })
    save()
  }
  const jump = (i: number) => {
    const h = get().history[i]
    if (!h) return
    set({ index: i, edit: h.edit }); save()
  }
  return {
    photoId: null, info: null, edit: defaultEdit(), history: [], index: -1, tool: 'none', activeMaskId: null, activeHealId: null,
    before: false, compareSplit: null, clipping: { shadows: false, highlights: false }, clipboard: null, loading: 'idle', error: null,

    async open(id) {
      if (get().photoId === id && get().info) return
      const token = ++openToken
      void get().flush()
      // never leave the previous photo's edit in place: anything done while loading would be saved onto this one
      set({ photoId: id, info: null, edit: defaultEdit(), history: [], index: -1, loading: 'info', error: null, activeMaskId: null, activeHealId: null, before: false, tool: get().tool === 'wbPicker' ? 'none' : get().tool })
      try {
        const [info, { edit }] = await Promise.all([api.info(id), api.getEdit(id)])
        if (token !== openToken) return
        const e = normalizeEdit(edit)
        set({ info, edit: e, history: [{ label: edit ? 'Opened' : 'Original', edit: e, at: Date.now() }], index: 0, loading: 'idle' })
        const v = useLibrary.getState().visible, i = v.indexOf(id)
        void api.prefetch([v[i + 1], v[i + 2], v[i - 1]].filter(Boolean)).catch(() => {})
      } catch (e) { if (token === openToken) set({ loading: 'error', error: (e as Error).message }) }
    },
    close() { void get().flush(); openToken++; set({ photoId: null, info: null, edit: defaultEdit(), history: [], index: -1, tool: 'none' }) },
    update(updater, label, opts) {
      if (!get().info) return
      const cur = get().edit
      let next: EditParams
      if (typeof updater === 'function') { next = structuredClone(cur); updater(next) } else next = mergeEdit(cur, updater)
      set({ edit: next })
      if (opts?.commit !== false) push(label)
    },
    commit(label) { push(label) },
    undo() { const { index } = get(); if (index > 0) jump(index - 1) },
    redo() { const { index, history } = get(); if (index < history.length - 1) jump(index + 1) },
    goto(i) { jump(i) },
    resetAll() { if (!get().info) return; set({ edit: defaultEdit(), activeMaskId: null, activeHealId: null }); push('Reset') },
    resetSection(k) { get().update((e) => { (e as any)[k] = (defaultEdit() as any)[k] }, `Reset ${SECTIONS.find((s) => s.key === k)?.label.toLowerCase() ?? k}`) },
    setTool(tool) { set((s) => ({ tool: s.tool === tool ? 'none' : tool })) },
    copy(sections) {
      const { edit, photoId, info } = get()
      if (!info) return
      const keys = sections ?? SECTIONS.filter((s) => s.on).map((s) => s.key)
      set({ clipboard: { edit: structuredClone(edit), sections: keys, fromName: useLibrary.getState().photos.get(photoId ?? '')?.fileName ?? '' } })
      toast.show('Settings copied')
    },
    paste() {
      const c = get().clipboard
      if (!c) return void toast.show('Nothing copied yet')
      if (!get().info) return
      set({ edit: copySections(get().edit, c.edit, c.sections) }); push('Paste settings')
    },
    async flush() {
      clearTimeout(timer)
      const batch = [...dirty]
      dirty.clear()
      await Promise.all(batch.map(async ([id, edit]) => {
        try {
          useLibrary.getState().upsert([await api.putEdit(id, isDefault(edit) ? null : edit)])
          renderPool.thumb(id, edit)
        } catch (e) {
          if (!dirty.has(id)) dirty.set(id, edit)
          toast.error('Edit not saved yet', (e as Error).message + ' Ephoto will try again on your next change.')
        }
      }))
    },
    replaceEdit(id, edit, label) {
      if (get().photoId !== id) return
      clearTimeout(timer)
      dirty.delete(id)
      if (!get().info) { set({ photoId: null }); return void get().open(id) } // still loading the old edit: start over
      const h = [...get().history.slice(0, get().index + 1), { label, edit, at: Date.now() }].slice(-200)
      set({ edit, history: h, index: h.length - 1 })
    },
    set(p) { set(p) },
  }
})
if (typeof window !== 'undefined') {
  // closing the window right after a change must not lose it
  const lastSave = () => {
    for (const [id, edit] of [...dirty]) if (api.putEditOnExit(id, isDefault(edit) ? null : edit)) dirty.delete(id)
    return dirty.size === 0
  }
  window.addEventListener('beforeunload', (e) => {
    if (!lastSave()) { void useDevelop.getState().flush(); e.preventDefault() } // big edit (long brush strokes): hold the window while it saves
  })
  window.addEventListener('pagehide', lastSave) // Safari can skip beforeunload
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void useDevelop.getState().flush() })
}
/** AI masks fetched this session, keyed photoId/aiMaskKey */
export const aiMaskCache = new Map<string, AiMask>()
