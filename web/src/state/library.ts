import { create } from 'zustand'
import { api } from '../api/client'
import type { Collection, FilterState, Photo } from '../types/models'
import { EMPTY_FILTER } from '../types/models'
import { fieldsOf } from '../ui/fields'
import { toast } from '../ui/toast'

export type LibrarySource = { kind: 'all' | 'lastImport' | 'picks' | 'rejects' | 'edited' } | { kind: 'folder'; path: string } | { kind: 'collection'; id: string }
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
  setSort(key: SortKey, desc: boolean): void
  setThumbSize(n: number): void
  /** click semantics: plain = single, toggle = cmd/ctrl, range = shift */
  select(id: string, mode?: 'single' | 'toggle' | 'range'): void
  selectAll(): void
  selectNone(): void
  setSelection(ids: string[], activeId?: string): void
  /** move active by delta in the visible list; returns the new id */
  step(delta: number): string | null
  /** optimistic metadata change on ids (default: selection) */
  setMeta(set: Parameters<typeof api.patchPhotos>[1], ids?: string[]): Promise<void>
  /** selection, or [activeId] when nothing is selected */
  targets(): string[]
}

/** the filters that ask for one value, and what a photo has of it */
export const FACET_OF: Record<'camera' | 'lens' | 'film' | 'keyword', (p: Photo) => (string | null)[]> = { camera: (p) => [p.camera], lens: (p) => [p.lens], film: (p) => [p.filmSimulation], keyword: (p) => p.keywords }
const FACETS = Object.entries(FACET_OF) as [keyof typeof FACET_OF, typeof FACET_OF.film][]
export function matches(p: Photo, f: FilterState): boolean {
  if (f.ratingMin && p.rating < f.ratingMin) return false
  if (f.flags.length && !f.flags.includes(p.flag)) return false
  if (f.labels.length && !f.labels.includes(p.label)) return false
  if (f.edited !== null && p.edited !== f.edited) return false
  if (f.isoMin !== null && (p.iso ?? 0) < f.isoMin) return false
  if (f.isoMax !== null && (p.iso ?? Infinity) > f.isoMax) return false
  if (f.dateFrom && (p.takenAt ?? '') < f.dateFrom) return false
  if (f.dateTo && (p.takenAt ?? '').slice(0, 10) > f.dateTo) return false
  if (FACETS.some(([key, of]) => f[key] && !of(p).includes(f[key]))) return false
  if (f.text) {
    const hay = `${p.fileName} ${p.title} ${p.caption} ${p.keywords.join(' ')} ${p.camera ?? ''} ${p.lens ?? ''} ${p.filmSimulation ?? ''}`.toLowerCase()
    if (!f.text.toLowerCase().split(/\s+/).every((w) => hay.includes(w))) return false
  }
  return true
}

/** is this path the folder itself, or somewhere inside it? */
export const isInside = (path: string, folder: string) => path === folder || path.startsWith(folder.replace(/[\\/]$/, '') + (folder.includes('\\') ? '\\' : '/'))
/** the photos of a collection that are still in the library */
export const members = (c: Collection, photos: Map<string, Photo>): Photo[] =>
  c.kind === 'smart' && c.rules ? [...photos.values()].filter((p) => matches(p, c.rules!)) : [...new Set(c.photoIds)].flatMap((id) => photos.get(id) ?? [])
const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0)

/** the photos of a source, before the filter */
export function inSource(photos: Map<string, Photo>, src: LibrarySource, collections: Collection[] = []): Photo[] {
  const all = [...photos.values()]
  switch (src.kind) {
    case 'all': return all
    case 'picks': return all.filter((p) => p.flag === 'pick')
    case 'rejects': return all.filter((p) => p.flag === 'reject')
    case 'edited': return all.filter((p) => p.edited)
    case 'folder': return all.filter((p) => isInside(p.folder, src.path))
    case 'collection': { const c = collections.find((c) => c.id === src.id); return c ? members(c, photos) : [] }
    case 'lastImport': {
      let last = all[0]
      for (const p of all) if (p.importedAt > last.importedAt) last = p
      return all.filter((p) => p.importId === last.importId)
    }
  }
}
function computeVisible(s: Pick<LibraryState, 'photos' | 'collections' | 'source' | 'filter' | 'sort'>): string[] {
  const list = inSource(s.photos, s.source, s.collections).filter((p) => matches(p, s.filter))
  const { key, desc } = s.sort, d = desc ? -1 : 1
  list.sort((a, b) => d * compare(a[key] ?? '', b[key] ?? '') || compare(a.fileName, b.fileName) || compare(a.copyName ?? '', b.copyName ?? ''))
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
  setSort(key, desc) { set((s) => recompute(s, { sort: { key, desc } })) },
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
  step(delta) {
    const id = neighbour(delta)
    if (id) get().select(id)
    return id
  },
  async setMeta(patch, ids) {
    const t = ids ?? get().targets()
    if (!t.length) return
    const prev = t.map((id) => get().photos.get(id)!).filter(Boolean)
    const { addKeywords, removeKeywords, ...plain } = patch
    get().upsert(prev.map((p) => ({ ...p, ...plain, keywords: [...new Set([...(plain.keywords ?? p.keywords), ...(addKeywords ?? [])])].filter((k) => !removeKeywords?.includes(k)) })))
    try { get().upsert(await api.patchPhotos(t, patch)) } catch (e) { get().upsert(prev); toast.error('Couldn’t save that change', e) }
  },
  targets() { const s = get(); return s.selection.size ? s.visible.filter((id) => s.selection.has(id)) : s.activeId ? [s.activeId] : [] },
}))
/** the library as it is right now, for handlers and actions; components use the hooks */
export const lib = useLibrary.getState
/** the photo `delta` places along from the active one; the first when none is active */
export function neighbour(delta: number): string | null {
  const { visible, activeId } = lib(), i = visible.indexOf(activeId!)
  return visible[Math.max(0, Math.min(visible.length - 1, i < 0 ? 0 : i + delta))] ?? null
}
/** several fields at once; draws again only when one of them changes */
export const useLib = fieldsOf(useLibrary)
