import { create } from 'zustand'
import { api } from '../api/client'
import type { Collection, FilterState, Flag, Photo } from '../types/models'
import { EMPTY_FILTER } from '../types/models'
import { toast } from '../ui/toast'

export type LibrarySource = { kind: 'all' } | { kind: 'lastImport' } | { kind: 'picks' } | { kind: 'rejects' } | { kind: 'edited' } | { kind: 'folder'; path: string } | { kind: 'collection'; id: string }
export type SortKey = 'takenAt' | 'importedAt' | 'fileName' | 'rating' | 'iso'
export type AppView = 'grid' | 'loupe' | 'compare' | 'develop'

interface LibraryState {
  ready: boolean
  photos: Map<string, Photo>
  collections: Collection[]
  view: AppView
  source: LibrarySource
  filter: FilterState
  sort: { key: SortKey; desc: boolean }
  /** ids after source + filter + sort. Recomputed by actions; read-only for UI */
  visible: string[]
  selection: Set<string>
  /** keyboard focus / primary photo of the selection */
  activeId: string | null
  thumbSize: number

  load(): Promise<void>
  upsert(ps: Photo[]): void
  drop(ids: string[]): void
  setView(v: AppView): void
  setSource(s: LibrarySource): void
  setFilter(f: Partial<FilterState>): void
  setSort(key: SortKey, desc?: boolean): void
  setThumbSize(n: number): void
  /** click semantics: plain = single, toggle = cmd/ctrl, range = shift */
  select(id: string, mode?: 'single' | 'toggle' | 'range'): void
  selectAll(): void
  selectNone(): void
  setSelection(ids: string[], activeId?: string): void
  /** move active by delta in the visible list; returns the new id */
  step(delta: number, extend?: boolean): string | null
  /** optimistic metadata change on ids (default: selection) */
  setMeta(set: Parameters<typeof api.patchPhotos>[1], ids?: string[]): Promise<void>
  toggleFlag(f: Exclude<Flag, null>, ids?: string[]): Promise<void>
  /** selection, or [activeId] when nothing is selected */
  targets(): string[]
}

export function matches(p: Photo, f: FilterState): boolean {
  if (f.ratingMin && p.rating < f.ratingMin) return false
  if (f.flags.length && !f.flags.includes(p.flag)) return false
  if (f.labels.length && !f.labels.includes(p.label)) return false
  if (f.edited !== null && p.edited !== f.edited) return false
  if (f.camera && p.camera !== f.camera) return false
  if (f.lens && p.lens !== f.lens) return false
  if (f.film && p.filmSimulation !== f.film) return false
  if (f.isoMin !== null && (p.iso ?? 0) < f.isoMin) return false
  if (f.isoMax !== null && (p.iso ?? Infinity) > f.isoMax) return false
  if (f.dateFrom && (p.takenAt ?? '') < f.dateFrom) return false
  if (f.dateTo && (p.takenAt ?? '').slice(0, 10) > f.dateTo) return false
  if (f.keyword && !p.keywords.includes(f.keyword)) return false
  if (f.text) {
    const hay = `${p.fileName} ${p.title} ${p.caption} ${p.keywords.join(' ')} ${p.camera ?? ''} ${p.lens ?? ''} ${p.filmSimulation ?? ''}`.toLowerCase()
    if (!f.text.toLowerCase().split(/\s+/).every((w) => hay.includes(w))) return false
  }
  return true
}

type Core = Pick<LibraryState, 'photos' | 'collections' | 'source' | 'filter' | 'sort'>
export function computeVisible(s: Core): string[] {
  let list = [...s.photos.values()]
  const src = s.source
  if (src.kind === 'folder') list = list.filter((p) => p.folder === src.path || p.folder.startsWith(src.path.replace(/[\\/]$/, '') + (src.path.includes('\\') ? '\\' : '/')))
  else if (src.kind === 'picks') list = list.filter((p) => p.flag === 'pick')
  else if (src.kind === 'rejects') list = list.filter((p) => p.flag === 'reject')
  else if (src.kind === 'edited') list = list.filter((p) => p.edited)
  else if (src.kind === 'lastImport') {
    let last: Photo | null = null
    for (const p of list) if (!last || p.importedAt > last.importedAt) last = p
    list = last ? list.filter((p) => p.importId === last!.importId) : []
  } else if (src.kind === 'collection') {
    const c = s.collections.find((c) => c.id === src.id)
    if (!c) list = []
    else if (c.kind === 'smart' && c.rules) list = list.filter((p) => matches(p, c.rules!))
    else { const set = new Set(c.photoIds); list = list.filter((p) => set.has(p.id)) }
  }
  list = list.filter((p) => matches(p, s.filter))
  const { key, desc } = s.sort
  const d = desc ? -1 : 1
  list.sort((a, b) => {
    const x = a[key] ?? '', y = b[key] ?? ''
    return x < y ? -d : x > y ? d : a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : (a.copyName ?? '') < (b.copyName ?? '') ? -1 : 1
  })
  return list.map((p) => p.id)
}

const recompute = (s: LibraryState, patch: Partial<LibraryState>): Partial<LibraryState> => ({ ...patch, visible: computeVisible({ ...s, ...patch }) })

export const useLibrary = create<LibraryState>((set, get) => ({
  ready: false, photos: new Map(), collections: [], view: 'grid', source: { kind: 'all' }, filter: EMPTY_FILTER,
  sort: { key: 'takenAt', desc: true }, visible: [], selection: new Set(), activeId: null, thumbSize: 220,

  async load() {
    const [photos, collections] = await Promise.all([api.photos(), api.collections()])
    set((s) => recompute(s, { ready: true, photos: new Map(photos.map((p) => [p.id, p])), collections }))
  },
  upsert(ps) { if (ps.length) set((s) => { const photos = new Map(s.photos); for (const p of ps) photos.set(p.id, p); return recompute(s, { photos }) }) },
  drop(ids) {
    set((s) => {
      const photos = new Map(s.photos), selection = new Set(s.selection)
      for (const id of ids) { photos.delete(id); selection.delete(id) }
      return recompute(s, { photos, selection, activeId: s.activeId && photos.has(s.activeId) ? s.activeId : null })
    })
  },
  setView(view) { set({ view }) },
  setSource(source) { set((s) => ({ ...recompute(s, { source }), selection: new Set(), activeId: null })) },
  setFilter(f) { set((s) => recompute(s, { filter: { ...s.filter, ...f } })) },
  setSort(key, desc) { set((s) => recompute(s, { sort: { key, desc: desc ?? (s.sort.key === key ? !s.sort.desc : s.sort.desc) } })) },
  setThumbSize(thumbSize) { set({ thumbSize }) },
  select(id, mode = 'single') {
    set((s) => {
      if (mode === 'toggle') {
        const selection = new Set(s.selection)
        selection.has(id) ? selection.delete(id) : selection.add(id)
        return { selection, activeId: selection.has(id) ? id : ([...selection].at(-1) ?? null) }
      }
      if (mode === 'range' && s.activeId) {
        const a = s.visible.indexOf(s.activeId), b = s.visible.indexOf(id)
        if (a >= 0 && b >= 0) return { selection: new Set([...s.selection, ...s.visible.slice(Math.min(a, b), Math.max(a, b) + 1)]) }
      }
      return { selection: new Set([id]), activeId: id }
    })
  },
  selectAll() { set((s) => ({ selection: new Set(s.visible), activeId: s.activeId ?? s.visible[0] ?? null })) },
  selectNone() { set({ selection: new Set() }) },
  setSelection(ids, activeId) { set({ selection: new Set(ids), activeId: activeId ?? ids[0] ?? null }) },
  step(delta, extend) {
    const s = get()
    if (!s.visible.length) return null
    const i = s.activeId ? s.visible.indexOf(s.activeId) : -1
    const id = s.visible[Math.max(0, Math.min(s.visible.length - 1, i < 0 ? 0 : i + delta))]
    set({ activeId: id, selection: extend ? new Set([...s.selection, id]) : new Set([id]) })
    return id
  },
  async setMeta(patch, ids) {
    const t = ids ?? get().targets()
    if (!t.length) return
    const prev = t.map((id) => get().photos.get(id)!).filter(Boolean)
    const { addKeywords, removeKeywords, ...plain } = patch
    get().upsert(prev.map((p) => ({ ...p, ...plain, keywords: [...new Set([...(plain.keywords ?? p.keywords), ...(addKeywords ?? [])])].filter((k) => !removeKeywords?.includes(k)) })))
    try { get().upsert(await api.patchPhotos(t, patch)) } catch (e) { get().upsert(prev); toast.error('Couldn’t save that change', (e as Error).message) }
  },
  async toggleFlag(f, ids) {
    const t = ids ?? get().targets()
    await get().setMeta({ flag: t.every((id) => get().photos.get(id)?.flag === f) ? null : f }, t)
  },
  targets() { const s = get(); return s.selection.size ? s.visible.filter((id) => s.selection.has(id)) : s.activeId ? [s.activeId] : [] },
}))
