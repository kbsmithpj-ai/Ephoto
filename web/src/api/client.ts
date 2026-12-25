/** Typed client for the local server. docs/API.md is the matching spec. Works in window and worker. */
import type {
  AiMask, AnalyzeResult, AppConfig, BlemishCandidate, Collection, ExportSettings, FsListing, HealPatch, HealResult, Job, ModelAddon, Photo,
  PhotoInfo, PixelLevel, PixelSource, Preset, Recipe, Snapshot,
} from '../types/models'
import type { AiMaskKind, EditParams, HealOp } from '../types/edits'

export class ApiError extends Error { constructor(public status: number, message: string) { super(message) } }

async function req(path: string, init?: RequestInit): Promise<Response> {
  let r: Response
  try { r = await fetch('/api' + path, init) } catch (e) {
    if ((e as Error).name === 'AbortError') throw e
    throw new ApiError(0, 'Can’t reach the Ephoto server. Is it still running?')
  }
  if (!r.ok) {
    let m = r.statusText
    try { m = (await r.json()).detail ?? m } catch { /* not json */ }
    throw new ApiError(r.status, typeof m === 'string' ? m : JSON.stringify(m))
  }
  return r
}
const get = async <T>(p: string, signal?: AbortSignal): Promise<T> => (await req(p, { signal })).json()
const send = async <T>(method: string, p: string, body?: unknown, signal?: AbortSignal): Promise<T> =>
  (await req(p, { method, signal, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })).json()

/** EPH1 container: 'EPH1' | u32le jsonLen | json utf8 | zero pad to 8 | payload */
export function parseContainer(buf: ArrayBuffer): { head: any; payload: ArrayBuffer; offset: number } {
  const dv = new DataView(buf)
  if (dv.getUint32(0, false) !== 0x45504831) throw new Error('bad container')
  const n = dv.getUint32(4, true)
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, n)))
  return { head, payload: buf, offset: (8 + n + 7) & ~7 }
}

export const api = {
  config: () => get<AppConfig>('/config'),
  saveSettings: (s: Record<string, unknown>) => send<{ ok: true }>('PATCH', '/settings', s),
  clearCache: () => send<{ ok: true }>('POST', '/cache/clear'),

  models: () => get<ModelAddon[]>('/models'),
  /** progress arrives as a job (kind 'model', done/total in bytes) */
  downloadModel: (name: string) => send<Job>('POST', `/models/${name}/download`),
  removeModel: (name: string) => send<{ ok: true }>('DELETE', `/models/${name}`),

  // ---- library
  photos: () => get<Photo[]>('/photos'),
  patchPhotos: (ids: string[], set: Partial<Pick<Photo, 'rating' | 'flag' | 'label' | 'title' | 'caption' | 'copyright' | 'keywords'>> & { addKeywords?: string[]; removeKeywords?: string[] }) =>
    send<Photo[]>('PATCH', '/photos', { ids, set }),
  /** removes from the catalog; deleteFiles also moves originals to the OS trash */
  removePhotos: (ids: string[], deleteFiles = false) => send<{ ok: true }>('POST', '/photos/remove', { ids, deleteFiles }),
  virtualCopy: (id: string) => send<Photo>('POST', `/photos/${id}/copy`),
  info: (id: string, signal?: AbortSignal) => get<PhotoInfo>(`/photos/${id}/info`, signal),
  thumbUrl: (p: Pick<Photo, 'id' | 'thumbRev'>, size: 256 | 512 | 1600 = 512) => `/api/photos/${p.id}/thumb?size=${size}&v=${p.thumbRev}`,
  /** upload a rendered thumbnail (JPEG blob, long edge 1024) after an edit */
  putThumb: async (id: string, blob: Blob, aspect: number) => (await req(`/photos/${id}/thumb?aspect=${aspect}`, { method: 'PUT', body: blob, headers: { 'Content-Type': 'image/jpeg' } })).json() as Promise<Photo>,
  locate: (id: string, path: string) => send<Photo>('POST', `/photos/${id}/locate`, { path }),
  reveal: (id: string) => send<{ ok: true }>('POST', `/photos/${id}/reveal`),

  // ---- import
  fs: (path = '') => get<FsListing>('/fs?path=' + encodeURIComponent(path)),
  /** mode 'add' references files in place; 'copy' copies into dest/{YYYY}/{YYYY-MM-DD} */
  importPaths: (b: { paths: string[]; recursive: boolean; mode: 'add' | 'copy'; dest?: string; keywords?: string[]; copyright?: string }) => send<Job>('POST', '/import', b),
  upload: async (file: File, importId: string) => (await req(`/upload?name=${encodeURIComponent(file.name)}&importId=${importId}`, { method: 'POST', body: file })).json() as Promise<Photo>,

  // ---- edits
  /** null = never edited */
  getEdit: (id: string) => get<{ edit: EditParams | null }>(`/photos/${id}/edit`),
  putEdit: (id: string, edit: EditParams | null) => send<Photo>('PUT', `/photos/${id}/edit`, { edit }),
  /** last-moment save while the window closes: the browser finishes it after the page is gone. False when it is too big for that (64 KB) */
  putEditOnExit: (id: string, edit: EditParams | null): boolean => {
    const body = JSON.stringify({ edit })
    if (new Blob([body]).size > 60_000) return false
    void fetch(`/api/photos/${id}/edit`, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body }).catch(() => {})
    return true
  },
  getEdits: (ids: string[]) => send<Record<string, EditParams | null>>('POST', '/edits/get', { ids }),
  putEdits: (edits: Record<string, EditParams | null>) => send<Photo[]>('POST', '/edits/put', { edits }),
  snapshots: (id: string) => get<Snapshot[]>(`/photos/${id}/snapshots`),
  addSnapshot: (id: string, name: string, edit: EditParams) => send<Snapshot>('POST', `/photos/${id}/snapshots`, { name, edit }),
  deleteSnapshot: (photoId: string, id: string) => send<{ ok: true }>('DELETE', `/photos/${photoId}/snapshots/${id}`),

  // ---- pixels
  pixels: async (id: string, level: PixelLevel, signal?: AbortSignal): Promise<PixelSource> => {
    const { head, payload, offset } = parseContainer(await (await req(`/photos/${id}/pixels?level=${level}`, { signal })).arrayBuffer())
    return { level, width: head.width, height: head.height, data: new Uint16Array(payload, offset, head.width * head.height * 3) }
  },
  /** hint: decode these in the background, nearest first */
  prefetch: (ids: string[]) => send<{ ok: true }>('POST', '/prefetch', { ids }),

  // ---- retouch / analysis
  heal: async (id: string, ops: HealOp[], level: PixelLevel, signal?: AbortSignal): Promise<HealResult> => {
    const r = await req(`/photos/${id}/heal`, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops, level }) })
    const { head, payload, offset } = parseContainer(await r.arrayBuffer())
    let o = offset
    const patches: HealPatch[] = head.patches.map((p: any) => { const n = p.w * p.h * 4; const data = new Uint16Array(payload, o, n); o += n * 2; return { ...p, data } })
    return { level, patches, sources: head.sources }
  },
  detectBlemishes: (id: string, b: { scope: 'skin' | 'dust' | 'all'; sensitivity: number; region?: { x: number; y: number; w: number; h: number } }, signal?: AbortSignal) =>
    send<{ spots: BlemishCandidate[] }>('POST', `/photos/${id}/blemishes`, b, signal),
  aiMask: async (id: string, kind: AiMaskKind, point?: [number, number], signal?: AbortSignal): Promise<AiMask> => {
    const q = point ? `&x=${point[0]}&y=${point[1]}` : ''
    const { head, payload, offset } = parseContainer(await (await req(`/photos/${id}/mask?kind=${kind}${q}`, { signal })).arrayBuffer())
    return { ...head, data: new Uint8Array(payload, offset, head.width * head.height) }
  },
  analyze: (id: string) => get<AnalyzeResult>(`/photos/${id}/analyze`),

  // ---- collections / presets / recipes
  collections: () => get<Collection[]>('/collections'),
  saveCollection: (c: Partial<Collection> & { name: string }) => send<Collection>('POST', '/collections', c),
  deleteCollection: (id: string) => send<{ ok: true }>('DELETE', `/collections/${id}`),
  collectionPhotos: (id: string, add: string[], remove: string[]) => send<Collection>('POST', `/collections/${id}/photos`, { add, remove }),
  /** user presets only; built-ins ship in the client */
  presets: () => get<Preset[]>('/presets'),
  savePreset: (p: Omit<Preset, 'id'> & { id?: string }) => send<Preset>('POST', '/presets', p),
  deletePreset: (id: string) => send<{ ok: true }>('DELETE', `/presets/${id}`),
  recipes: () => get<Recipe[]>('/recipes'),
  saveRecipe: (r: Omit<Recipe, 'id'> & { id?: string }) => send<Recipe>('POST', '/recipes', r),
  deleteRecipe: (id: string) => send<{ ok: true }>('DELETE', `/recipes/${id}`),
  /** user .cube LUT looks: id 'lut:<id>' */
  luts: () => get<{ id: string; name: string; size: number }[]>('/luts'),
  lut: async (id: string) => (await req(`/luts/${id}`)).text(),
  addLut: (name: string, cube: string) => send<{ id: string; name: string; size: number }>('POST', '/luts', { name, cube }),
  deleteLut: (id: string) => send<{ ok: true }>('DELETE', `/luts/${id}`),

  // ---- export. The client renders pixels, the server encodes, tags and writes.
  /** body: interleaved RGB, u8 or u16le, already in settings.colorSpace with its transfer curve, already resized + sharpened */
  exportImage: async (b: { photoId: string; settings: ExportSettings; seq: number; width: number; height: number; bits: 8 | 16; data: Uint8Array | Uint16Array }): Promise<{ path: string; bytes: number; skipped: boolean }> => {
    const head = new TextEncoder().encode(JSON.stringify({ photoId: b.photoId, settings: b.settings, seq: b.seq, width: b.width, height: b.height, bits: b.bits }))
    const off = (8 + head.length + 7) & ~7
    const pre = new Uint8Array(off); pre.set([0x45, 0x50, 0x48, 0x31]); new DataView(pre.buffer).setUint32(4, head.length, true); pre.set(head, 8)
    return (await req('/export/image', { method: 'POST', body: new Blob([pre, b.data as unknown as BlobPart]), headers: { 'Content-Type': 'application/octet-stream' } })).json()
  },
  revealPath: (path: string) => send<{ ok: true }>('POST', '/reveal', { path }),

  // ---- jobs
  jobs: () => get<Job[]>('/jobs'),
  cancelJob: (id: string) => send<{ ok: true }>('POST', `/jobs/${id}/cancel`),
  /** SSE: {type:'job',job} | {type:'photos',photos:Photo[]} | {type:'removed',ids:string[]} */
  events: (on: (e: ServerEvent) => void): (() => void) => {
    const es = new EventSource('/api/events'); es.onmessage = (m) => on(JSON.parse(m.data)); return () => es.close()
  },
}
export type ServerEvent = { type: 'job'; job: Job } | { type: 'photos'; photos: Photo[] } | { type: 'removed'; ids: string[] }
