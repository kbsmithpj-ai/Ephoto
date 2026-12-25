import { create } from 'zustand'
import { api } from '../api/client'
import type { AiMask, PhotoInfo } from '../types/models'
import type { DeepPartial, EditParams, SectionKey } from '../types/edits'
import { copyTo } from '../recipes/steps'
import { defaultEdit, mergeEdit, normalizeEdit, same, SECTIONS } from '../types/edits'
import { useLibrary } from './library'
import { fieldsOf } from '../ui/fields'
import { toast } from '../ui/toast'
import { renderPool } from '../services/renderPool'

export type Tool = 'none' | 'crop' | 'heal' | 'mask' | 'wbPicker'
interface HistoryEntry { label: string; edit: EditParams; at: number }
interface Clipboard { edit: EditParams; sections: SectionKey[]; fromName: string; /** the photo it came from: a crop is refitted to photos of another shape */ size?: { width: number; height: number } }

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
  copy(sections?: SectionKey[]): void
  paste(): void
  /** write immediately (navigation / export) */
  flush(): Promise<void>
  /** batch work just saved a new edit for this photo: drop any pending autosave of the old one, and show it when the photo is open */
  replaceEdit(id: string, edit: EditParams, label: string): void
  set(p: Partial<Pick<DevelopState, 'activeMaskId' | 'activeHealId' | 'before' | 'compareSplit' | 'clipping'>>): void
}

let timer: ReturnType<typeof setTimeout> | undefined
/** unsaved edits by photo id: a failed save must survive moving on to the next photo */
const dirty = new Map<string, EditParams>()
/** saves on their way to the server */
const sending = new Map<string, { edit: EditParams; done: Promise<void> }>()
let openToken = 0

/** what the server keeps: nothing for a photo without edits */
const stored = (e: EditParams) => (same(e, defaultEdit()) ? null : e)
const nothingOpen = () => ({ info: null, edit: defaultEdit(), history: [], index: -1, activeMaskId: null, activeHealId: null })
/** AI masks fetched this session, keyed photoId/aiMaskKey */
export const aiMaskCache = new Map<string, AiMask>()
/** up to 1.7 MB each, so a long session keeps those of recent photos only */
const MASKS_KEPT = 24

export const useDevelop = create<DevelopState>((set, get) => {
  const save = () => {
    const { photoId, info, edit } = get()
    if (!photoId || !info) return // `edit` only belongs to photoId once info has arrived
    dirty.set(photoId, edit)
    clearTimeout(timer)
    timer = setTimeout(() => void get().flush(), 120) // short: this only runs on release, and saving is cheap
  }
  /** never rejects: an edit that couldn't be saved goes back to the unsaved ones */
  const send = async (id: string, edit: EditParams, earlier?: Promise<void>): Promise<void> => {
    await earlier // saves of one photo arrive in order
    if (sending.get(id)?.edit !== edit) return // replaced while it waited: a newer save follows, or batch work has already saved over it
    try {
      useLibrary.getState().upsert([await api.putEdit(id, stored(edit))])
      renderPool.thumb(id, edit)
    } catch (e) {
      if (sending.get(id)?.edit !== edit) return // a newer save or batch work has replaced this one: trying it again would undo that
      if (!dirty.has(id)) dirty.set(id, edit)
      toast.error('Edit not saved yet', (e as Error).message + ' Ephoto will try again on your next change.')
    }
  }
  const record = (edit: EditParams, label: string) => set((s) => {
    const history = [...s.history.slice(0, s.index + 1), { label, edit, at: Date.now() }].slice(-200)
    return { edit, history, index: history.length - 1 }
  })
  const commit = (label: string) => {
    const { history, index, edit, info } = get()
    if (!info || (history[index] && same(history[index].edit, edit))) return
    record(edit, label); save()
  }
  const goto = (i: number) => {
    const h = get().history[i]
    if (!h) return
    set({ index: i, edit: h.edit }); save()
  }
  return {
    ...nothingOpen(), photoId: null, tool: 'none',
    before: false, compareSplit: null, clipping: { shadows: false, highlights: false }, clipboard: null, loading: 'idle', error: null,

    async open(id) {
      if (get().photoId === id && get().info) return
      const token = ++openToken
      const own = dirty.get(id) ?? sending.get(id)?.edit // newer than what the server would answer
      void get().flush()
      // never leave the previous photo's edit in place: anything done while loading would be saved onto this one
      set((s) => ({ ...nothingOpen(), photoId: id, loading: 'info', error: null, before: false, tool: s.tool === 'wbPicker' ? 'none' : s.tool }))
      if (aiMaskCache.size > MASKS_KEPT) for (const k of aiMaskCache.keys()) if (!k.startsWith(id + '/')) aiMaskCache.delete(k)
      try {
        const [info, { edit }] = await Promise.all([api.info(id), api.getEdit(id)])
        if (token !== openToken) return
        const e = own ?? normalizeEdit(edit)
        set({ info, edit: e, history: [{ label: (own ? stored(own) : edit) ? 'Opened' : 'Original', edit: e, at: Date.now() }], index: 0, loading: 'idle' })
        const v = useLibrary.getState().visible, i = v.indexOf(id)
        void api.prefetch([v[i + 1], v[i + 2], v[i - 1]].filter(Boolean)).catch(() => {})
      } catch (e) { if (token === openToken) set({ loading: 'error', error: (e as Error).message }) }
    },
    close() { void get().flush(); openToken++; set({ ...nothingOpen(), photoId: null, tool: 'none' }) },
    update(updater, label, opts) {
      if (!get().info) return
      const cur = get().edit
      let next: EditParams
      if (typeof updater === 'function') { next = structuredClone(cur); updater(next) } else next = mergeEdit(cur, updater)
      set({ edit: next })
      if (opts?.commit !== false) commit(label)
    },
    commit, goto, set,
    undo() { goto(get().index - 1) },
    redo() { goto(get().index + 1) },
    resetAll() { if (!get().info) return; set({ edit: defaultEdit(), activeMaskId: null, activeHealId: null }); commit('Reset') },
    copy(sections) {
      const { edit, photoId, info } = get()
      if (!info) return
      const keys = sections ?? SECTIONS.filter((s) => s.on).map((s) => s.key)
      set({ clipboard: { edit: structuredClone(edit), sections: keys, fromName: useLibrary.getState().photos.get(photoId ?? '')?.fileName ?? '', size: { width: info.width, height: info.height } } })
      toast.show('Settings copied')
    },
    paste() {
      const c = get().clipboard
      if (!c) return void toast.show('Nothing copied yet')
      const to = get().info
      if (!to) return
      set({ edit: copyTo(get().edit, c.edit, c.sections, c.size, to) }); commit('Paste settings')
    },
    async flush() {
      clearTimeout(timer)
      const batch = [...dirty]
      dirty.clear()
      for (const [id, edit] of batch) {
        const earlier = sending.get(id)?.done
        const one = { edit, done: send(id, edit, earlier) }
        sending.set(id, one)
        void one.done.then(() => { if (sending.get(id) === one) sending.delete(id) })
      }
      await Promise.all([...sending.values()].map((s) => s.done))
    },
    replaceEdit(id, edit, label) {
      dirty.delete(id)
      const old = sending.get(id)
      if (old) old.edit = edit // still on its way: later saves wait for it, but it must not come back if it fails
      if (get().photoId !== id) return
      clearTimeout(timer)
      if (!get().info) { set({ photoId: null }); return void get().open(id) } // still loading the old edit: start over
      record(edit, label)
    },
  }
})
export const useDevOf = fieldsOf(useDevelop)
if (typeof window !== 'undefined') {
  Object.assign(window, { ephotoSave: () => useDevelop.getState().flush() }) // Ephoto.app waits for this before it quits
  // closing the window right after a change must not lose it
  const lastSave = () => {
    for (const [id, s] of sending) if (!dirty.has(id)) void api.putEditOnExit(id, stored(s.edit)) // the window may take the running save with it
    for (const [id, edit] of [...dirty]) if (api.putEditOnExit(id, stored(edit))) dirty.delete(id)
    return dirty.size === 0
  }
  window.addEventListener('beforeunload', (e) => {
    if (!lastSave()) { void useDevelop.getState().flush(); e.preventDefault() } // big edit (long brush strokes): hold the window while it saves
  })
  window.addEventListener('pagehide', lastSave) // Safari can skip beforeunload
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void useDevelop.getState().flush() })
}
