import { useLibrary } from '../state/library'
import { RenderCore } from './renderCore'
import type { Call, FromWorker, ToWorker } from './renderWorker'

type Backend = Pick<RenderCore, 'thumb' | 'previews' | 'export' | 'idle'>
const cancelled = () => new DOMException('Cancelled', 'AbortError')
interface Pending { ok(v: unknown): void; fail(e: Error): void; progress?: (f: number) => void }
/** RenderCore on the other side of a worker */
class WorkerLink implements Backend {
  private n = 0; private pending = new Map<number, Pending>()
  constructor(private w: Worker) {
    const take = (id: number) => { const p = this.pending.get(id); this.pending.delete(id); return p }
    w.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
      if (m.t === 'photo') useLibrary.getState().upsert([m.photo])
      else if (m.t === 'progress') this.pending.get(m.id)?.progress?.(m.f)
      else if (m.t === 'done') take(m.id)?.ok(m.result)
      else if (m.t === 'fail') take(m.id)?.fail(m.name === 'AbortError' ? cancelled() : Object.assign(new Error(m.message), { name: m.name }))
    }
    w.onerror = (e) => { for (const p of this.pending.values()) p.fail(new Error(e.message || 'Background rendering stopped')); this.pending.clear(); link = null; w.terminate() }
  }
  private send(m: ToWorker): void { this.w.postMessage(m) }
  private call<T>(job: Call, signal?: AbortSignal, progress?: (f: number) => void): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelled())
    const id = ++this.n, stop = () => this.send({ t: 'cancel', id })
    signal?.addEventListener('abort', stop)
    return new Promise<unknown>((ok, fail) => { this.pending.set(id, { ok, fail, progress }); this.send({ ...job, id }) }).finally(() => signal?.removeEventListener('abort', stop)) as Promise<T>
  }
  thumb: Backend['thumb'] = (...args) => this.send({ t: 'thumb', args })
  previews: Backend['previews'] = (id, edits, longEdge, signal) => this.call({ t: 'previews', args: [id, edits, longEdge] }, signal)
  export: Backend['export'] = (id, edit, settings, seq, onProgress, signal) => this.call({ t: 'export', args: [id, edit, settings, seq] }, signal, onProgress)
  idle: Backend['idle'] = () => this.call({ t: 'idle', args: [] })
}
const onMainThread = (): Backend => { const core = new RenderCore(); core.onPhoto = (p) => useLibrary.getState().upsert([p]); return core }

/** started on first use; reset if the worker dies */
let link: Promise<Backend> | null = null
const backend = (): Promise<Backend> => (link ??= new Promise<Backend>((ok) => {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return ok(onMainThread())
  const w = new Worker(new URL('./renderWorker.ts', import.meta.url), { type: 'module' })
  const fallback = () => { w.terminate(); ok(onMainThread()) }
  w.onerror = fallback
  w.onmessage = (e: MessageEvent<FromWorker>) => { if (e.data.t === 'ready') { if (e.data.ok) ok(new WorkerLink(w)); else fallback() } }
}))
/**
 * Background GPU rendering in a worker with its own engines, so batch work never blocks the editor.
 * Previews go first; one export runs alongside; thumbnails fill in behind. Falls back to the main thread
 * when the browser has no WebGL2 in workers.
 */
export const renderPool: Backend = {
  /** render + upload a catalog thumbnail; coalesces repeat calls per photo; low priority; upserts result into useLibrary */
  thumb(photoId, edit) {
    if (typeof document === 'undefined') return // unit tests: nothing to draw with
    // unedited photos show the camera's own JPEG: only drop what may still be queued
    const reset = useLibrary.getState().photos.get(photoId)?.edited === false
    if (reset && !link) return
    void backend().then((b) => b.thumb(photoId, reset ? null : edit)).catch((e) => console.warn('Thumbnail not updated', e))
  },
  /** several edits of one photo as small bitmaps (preset hover/thumbnail strips) */
  previews: async (...a) => (await backend()).previews(...a),
  /** full-res render (incl. heals + AI masks) and hand-off to the server encoder */
  export: async (...a) => (await backend()).export(...a),
  /** resolves when queued thumbs are done */
  idle: async () => { if (link) await (await link).idle() },
}
