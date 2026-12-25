import { useLibrary } from '../state/library'
import type { EditParams } from '../types/edits'
import type { ExportSettings } from '../types/models'
import { RenderCore } from './renderCore'
import type { ExportResult } from './renderCore'
import type { FromWorker, ToWorker } from './renderWorker'

/**
 * Background GPU rendering in a worker with its own engines, so batch work never blocks the editor.
 * Previews go first; one export runs alongside; thumbnails fill in behind. Falls back to the main thread
 * when the browser has no WebGL2 in workers.
 */
export interface RenderPool {
  /** render + upload a catalog thumbnail; coalesces repeat calls per photo; low priority; upserts result into useLibrary */
  thumb(photoId: string, edit: EditParams): void
  /** several edits of one photo as small bitmaps (preset hover/thumbnail strips) */
  previews(photoId: string, edits: EditParams[], longEdge: number, signal?: AbortSignal): Promise<ImageBitmap[]>
  /** full-res render (incl. heals + AI masks) and hand-off to the server encoder */
  export(photoId: string, edit: EditParams, s: ExportSettings, seq: number, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<{ path: string; bytes: number; skipped: boolean }>
  /** resolves when queued thumbs are done */
  idle(): Promise<void>
}

const cancelled = () => new DOMException('Cancelled', 'AbortError')
interface Pending { ok(v: unknown): void; fail(e: Error): void; progress?: (f: number) => void }
class WorkerLink {
  private n = 0; private pending = new Map<number, Pending>()
  constructor(private w: Worker) {
    const take = (id: number) => { const p = this.pending.get(id); this.pending.delete(id); return p }
    w.onmessage = (ev: MessageEvent<FromWorker>) => {
      const m = ev.data
      if (m.t === 'photo') useLibrary.getState().upsert([m.photo])
      else if (m.t === 'progress') this.pending.get(m.id)?.progress?.(m.f)
      else if (m.t === 'done') take(m.id)?.ok(m.result)
      else if (m.t === 'fail') take(m.id)?.fail(m.name === 'AbortError' ? cancelled() : Object.assign(new Error(m.message), { name: m.name }))
    }
    w.onerror = (e) => { for (const p of this.pending.values()) p.fail(new Error(e.message || 'Background rendering stopped')); this.pending.clear(); link = null; w.terminate() }
  }
  send(m: ToWorker): void { this.w.postMessage(m) }
  call<T>(make: (id: number) => ToWorker, signal?: AbortSignal, progress?: (f: number) => void): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelled())
    const id = ++this.n
    return new Promise<T>((ok, fail) => {
      const stop = () => this.send({ t: 'cancel', id }), end = () => signal?.removeEventListener('abort', stop)
      signal?.addEventListener('abort', stop)
      this.pending.set(id, { ok: (v) => { end(); ok(v as T) }, fail: (e) => { end(); fail(e) }, progress })
      this.send(make(id))
    })
  }
}
type Backend = Omit<RenderPool, 'thumb'> & { thumb(photoId: string, edit: EditParams | null): void }
const viaWorker = (l: WorkerLink): Backend => ({
  thumb: (photoId, edit) => l.send({ t: 'thumb', photoId, edit }),
  previews: (photoId, edits, longEdge, signal) => l.call((id) => ({ t: 'previews', id, photoId, edits, longEdge }), signal),
  export: (photoId, edit, settings, seq, onProgress, signal) => l.call<ExportResult>((id) => ({ t: 'export', id, job: { photoId, edit, settings, seq } }), signal, onProgress),
  idle: () => l.call((id) => ({ t: 'idle', id })),
})
const viaMain = (): Backend => {
  const core = new RenderCore()
  core.onPhoto = (p) => useLibrary.getState().upsert([p])
  return { thumb: (id, e) => core.thumb(id, e), previews: (...a) => core.previews(...a), export: (photoId, edit, settings, seq, p, s) => core.export({ photoId, edit, settings, seq }, p, s), idle: () => core.idle() }
}

/** started on first use; reset if the worker dies */
let link: Promise<Backend> | null = null
const backend = (): Promise<Backend> => (link ??= new Promise<Backend>((ok) => {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return ok(viaMain())
  const w = new Worker(new URL('./renderWorker.ts', import.meta.url), { type: 'module' })
  const fallback = () => { w.terminate(); ok(viaMain()) }
  w.onerror = fallback
  w.onmessage = (e: MessageEvent<FromWorker>) => { if (e.data.t === 'ready') { if (e.data.ok) ok(viaWorker(new WorkerLink(w))); else fallback() } }
}))
export const renderPool: RenderPool = {
  thumb(photoId, edit) {
    if (typeof document === 'undefined') return // unit tests: nothing to draw with
    // unedited photos show the camera's own JPEG: only drop what may still be queued
    const reset = useLibrary.getState().photos.get(photoId)?.edited === false
    if (reset && !link) return
    void backend().then((b) => b.thumb(photoId, reset ? null : edit)).catch((e) => console.warn('Thumbnail not updated', e))
  },
  previews: async (...a) => (await backend()).previews(...a),
  export: async (...a) => (await backend()).export(...a),
  idle: async () => { if (link) await (await link).idle() },
}
