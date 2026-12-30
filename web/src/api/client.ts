/** Typed client for the local server. docs/API.md is the matching spec. Works in window and worker. */
import type {
  AiMask, AnalyzeResult, AppConfig, BlemishCandidate, Collection, DriveAccount, ExportSettings, FsListing, HealPatch, HealResult, Job, ModelAddon, Photo,
  PhotoInfo, PixelLevel, PixelSource, Preset, Recipe, Snapshot,
} from '../types/models'
import type { AiMaskKind, EditParams, HealOp } from '../types/edits'

async function req(path: string, init?: RequestInit): Promise<Response> {
  let r: Response
  try { r = await fetch('/api' + path, init) } catch (e) {
    if ((e as Error).name === 'AbortError') throw e
    throw new Error('Can’t reach the Ephoto server. Is it still running?')
  }
  if (!r.ok) {
    let m = r.statusText
    try { m = (await r.json()).detail ?? m } catch { /* not json */ }
    throw new Error(typeof m === 'string' ? m : JSON.stringify(m))
  }
  return r
}
type Ok = { ok: true }
/** not saved yet: the server gives it an id */
export type Draft<T> = Omit<T, 'id'> & { id?: string }
type Lut = { id: string; name: string; size: number }
export type ExportResult = { path: string; bytes: number; skipped: boolean }
const pack = (method: string, body?: unknown, signal?: AbortSignal): RequestInit => ({ method, signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const json = async <T>(p: string, init?: RequestInit): Promise<T> => (await req(p, init)).json()
const get = <T>(p: string, signal?: AbortSignal) => json<T>(p, { signal })
const post = <T>(p: string, body?: unknown, signal?: AbortSignal) => json<T>(p, pack('POST', body, signal))
const del = (p: string) => json<Ok>(p, pack('DELETE'))

/** EPH1 container: 'EPH1' | u32le jsonLen | json utf8 | zero pad to 8 | payload */
async function container(p: string, init: RequestInit): Promise<{ head: any; payload: ArrayBuffer; offset: number }> {
  const buf = await (await req(p, init)).arrayBuffer(), dv = new DataView(buf)
  if (dv.getUint32(0, false) !== 0x45504831) throw new Error('bad container')
  const n = dv.getUint32(4, true)
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, n)))
  return { head, payload: buf, offset: (8 + n + 7) & ~7 }
}

export const api = {
  config: () => get<AppConfig>('/config'),
  saveSettings: (s: Record<string, unknown>) => json<Ok>('/settings', pack('PATCH', s)),
  clearCache: () => post<Ok>('/cache/clear'),

  models: () => get<ModelAddon[]>('/models'),
  /** progress arrives as a job (kind 'model', done/total in bytes) */
  downloadModel: (name: string) => post<Job>(`/models/${name}/download`),
  removeModel: (name: string) => del(`/models/${name}`),

  // ---- library
  photos: () => get<Photo[]>('/photos'),
  patchPhotos: (ids: string[], set: Partial<Pick<Photo, 'rating' | 'flag' | 'label' | 'title' | 'caption' | 'copyright' | 'keywords'>> & { addKeywords?: string[]; removeKeywords?: string[] }) =>
    json<Photo[]>('/photos', pack('PATCH', { ids, set })),
  /** removes from the catalog; deleteFiles also moves originals to the OS trash */
  removePhotos: (ids: string[], deleteFiles = false) => post<Ok>('/photos/remove', { ids, deleteFiles }),
  virtualCopy: (id: string) => post<Photo>(`/photos/${id}/copy`),
  info: (id: string, signal?: AbortSignal) => get<PhotoInfo>(`/photos/${id}/info`, signal),
  thumbUrl: (p: Pick<Photo, 'id' | 'thumbRev'>, size: 256 | 512 | 1600 = 512) => `/api/photos/${p.id}/thumb?size=${size}&v=${p.thumbRev}`,
  /** upload a rendered thumbnail (JPEG blob, long edge 1024) after an edit */
  putThumb: (id: string, blob: Blob, aspect: number) => json<Photo>(`/photos/${id}/thumb?aspect=${aspect}`, { method: 'PUT', body: blob, headers: { 'Content-Type': 'image/jpeg' } }),
  locate: (id: string, path: string) => post<Photo>(`/photos/${id}/locate`, { path }),
  reveal: (id: string) => post<Ok>(`/photos/${id}/reveal`),

  // ---- import
  fs: (path = '') => get<FsListing>('/fs?path=' + encodeURIComponent(path)),
  /** mode 'add' references files in place; 'copy' copies into dest/{folder}, or dest/{YYYY}/{YYYY-MM-DD} without one */
  importPaths: (b: { paths: string[]; recursive: boolean; mode: 'add' | 'copy'; dest?: string; folder?: string; keywords?: string[]; copyright?: string }) => post<Job>('/import', b),
  upload: (file: File, importId: string, folder = '') => json<Photo>(`/upload?name=${encodeURIComponent(file.name)}&importId=${importId}&folder=${encodeURIComponent(folder)}`, { method: 'POST', body: file }),

  // ---- edits
  /** null = never edited */
  getEdit: (id: string) => get<{ edit: EditParams | null }>(`/photos/${id}/edit`),
  putEdit: (id: string, edit: EditParams | null) => json<Photo>(`/photos/${id}/edit`, pack('PUT', { edit })),
  /** last-moment save while the window closes: the browser finishes it after the page is gone. False when it is too big for that (64 KB) */
  putEditOnExit: (id: string, edit: EditParams | null): boolean => {
    const init = pack('PUT', { edit })
    if (new Blob([init.body as string]).size > 60_000) return false
    void fetch(`/api/photos/${id}/edit`, { ...init, keepalive: true }).catch(() => {})
    return true
  },
  getEdits: (ids: string[]) => post<Record<string, EditParams | null>>('/edits/get', { ids }),
  putEdits: (edits: Record<string, EditParams | null>) => post<Photo[]>('/edits/put', { edits }),
  snapshots: (id: string) => get<Snapshot[]>(`/photos/${id}/snapshots`),
  addSnapshot: (id: string, name: string, edit: EditParams) => post<Snapshot>(`/photos/${id}/snapshots`, { name, edit }),
  deleteSnapshot: (photoId: string, id: string) => del(`/photos/${photoId}/snapshots/${id}`),

  // ---- pixels
  pixels: async (id: string, level: PixelLevel, signal?: AbortSignal): Promise<PixelSource> => {
    const { head, payload, offset } = await container(`/photos/${id}/pixels?level=${level}`, { signal })
    return { level, width: head.width, height: head.height, data: new Uint16Array(payload, offset, head.width * head.height * 3) }
  },
  /** hint: decode these in the background, nearest first */
  prefetch: (ids: string[]) => post<Ok>('/prefetch', { ids }),

  // ---- retouch / analysis
  heal: async (id: string, ops: HealOp[], level: PixelLevel, signal?: AbortSignal): Promise<HealResult> => {
    let { head, payload, offset } = await container(`/photos/${id}/heal`, pack('POST', { ops, level }, signal))
    const patches: HealPatch[] = head.patches.map((p: any) => { const data = new Uint16Array(payload, offset, p.w * p.h * 4); offset += data.byteLength; return { ...p, data } })
    return { level, patches, sources: head.sources }
  },
  detectBlemishes: (id: string, b: { scope: 'skin' | 'dust' | 'all'; sensitivity: number; region?: { x: number; y: number; w: number; h: number } }, signal?: AbortSignal) =>
    post<{ spots: BlemishCandidate[] }>(`/photos/${id}/blemishes`, b, signal),
  aiMask: async (id: string, kind: AiMaskKind, point?: [number, number], signal?: AbortSignal): Promise<AiMask> => {
    const q = point ? `&x=${point[0]}&y=${point[1]}` : ''
    const { head, payload, offset } = await container(`/photos/${id}/mask?kind=${kind}${q}`, { signal })
    return { ...head, data: new Uint8Array(payload, offset, head.width * head.height) }
  },
  analyze: (id: string) => get<AnalyzeResult>(`/photos/${id}/analyze`),

  // ---- collections / presets / recipes
  collections: () => get<Collection[]>('/collections'),
  saveCollection: (c: Partial<Collection> & { name: string }) => post<Collection>('/collections', c),
  deleteCollection: (id: string) => del(`/collections/${id}`),
  collectionPhotos: (id: string, add: string[], remove: string[]) => post<Collection>(`/collections/${id}/photos`, { add, remove }),
  /** user presets only; built-ins ship in the client */
  presets: () => get<Preset[]>('/presets'),
  savePreset: (p: Draft<Preset>) => post<Preset>('/presets', p),
  deletePreset: (id: string) => del(`/presets/${id}`),
  recipes: () => get<Recipe[]>('/recipes'),
  saveRecipe: (r: Draft<Recipe>) => post<Recipe>('/recipes', r),
  deleteRecipe: (id: string) => del(`/recipes/${id}`),
  /** user .cube LUT looks: id 'lut:<id>' */
  luts: () => get<Lut[]>('/luts'),
  lut: async (id: string) => (await req(`/luts/${id}`)).text(),
  addLut: (name: string, cube: string) => post<Lut>('/luts', { name, cube }),
  deleteLut: (id: string) => del(`/luts/${id}`),

  // ---- export. The client renders pixels, the server encodes, tags and writes.
  /** body: interleaved RGB, u8 or u16le, already in settings.colorSpace with its transfer curve, already resized + sharpened */
  exportImage: async ({ data, ...about }: { photoId: string; settings: ExportSettings; seq: number; width: number; height: number; bits: 8 | 16; data: Uint8Array | Uint16Array }): Promise<ExportResult> => {
    const head = new TextEncoder().encode(JSON.stringify(about))
    const off = (8 + head.length + 7) & ~7
    const pre = new Uint8Array(off); pre.set([0x45, 0x50, 0x48, 0x31]); new DataView(pre.buffer).setUint32(4, head.length, true); pre.set(head, 8)
    return json('/export/image', { method: 'POST', body: new Blob([pre, data as unknown as BlobPart]), headers: { 'Content-Type': 'application/octet-stream' } })
  },
  /** Google Drives on this computer */
  drive: () => get<DriveAccount[]>('/drive'),
  /** the folder to export to in one of them, made if needed */
  openDrive: (path: string) => post<{ path: string }>('/drive', { path }),
  revealPath: (path: string) => post<Ok>('/reveal', { path }),

  // ---- jobs
  jobs: () => get<Job[]>('/jobs'),
  cancelJob: (id: string) => post<Ok>(`/jobs/${id}/cancel`),
  /** SSE: {type:'job',job} | {type:'photos',photos:Photo[]} | {type:'removed',ids:string[]} */
  events: (on: (e: ServerEvent) => void): (() => void) => {
    const es = new EventSource('/api/events'); es.onmessage = (m) => on(JSON.parse(m.data)); return () => es.close()
  },
}
export type ServerEvent = { type: 'job'; job: Job } | { type: 'photos'; photos: Photo[] } | { type: 'removed'; ids: string[] }
