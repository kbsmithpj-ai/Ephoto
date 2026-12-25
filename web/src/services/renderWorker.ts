/** Worker entry: message plumbing around RenderCore. Protocol is private to renderPool.ts. */
import type { EditParams } from '../types/edits'
import type { Photo } from '../types/models'
import type { ExportJob, ExportResult } from './renderCore'
import { RenderCore } from './renderCore'

export type ToWorker =
  | { t: 'thumb'; photoId: string; edit: EditParams | null } | { t: 'previews'; id: number; photoId: string; edits: EditParams[]; longEdge: number }
  | { t: 'export'; id: number; job: ExportJob } | { t: 'cancel'; id: number } | { t: 'idle'; id: number }
export type FromWorker =
  | { t: 'ready'; ok: boolean } | { t: 'photo'; photo: Photo } | { t: 'progress'; id: number; f: number }
  | { t: 'done'; id: number; result: ImageBitmap[] | ExportResult | null } | { t: 'fail'; id: number; name: string; message: string }

const post = (m: FromWorker, move: Transferable[] = []) => (self as unknown as { postMessage(m: FromWorker, t: Transferable[]): void }).postMessage(m, move)
const core = new RenderCore(), running = new Map<number, AbortController>()
core.onPhoto = (photo) => post({ t: 'photo', photo })
const job = (id: number, run: (signal: AbortSignal) => Promise<ImageBitmap[] | ExportResult | null>) => {
  const ac = new AbortController(); running.set(id, ac)
  void run(ac.signal).then((result) => post({ t: 'done', id, result }, Array.isArray(result) ? result : []), (e: Error) => post({ t: 'fail', id, name: e?.name ?? 'Error', message: e?.message ?? String(e) })).finally(() => running.delete(id))
}
self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data
  if (m.t === 'thumb') core.thumb(m.photoId, m.edit)
  else if (m.t === 'previews') job(m.id, (s) => core.previews(m.photoId, m.edits, m.longEdge, s))
  else if (m.t === 'export') job(m.id, (s) => core.export(m.job, (f) => post({ t: 'progress', id: m.id, f }), s))
  else if (m.t === 'idle') job(m.id, () => core.idle().then(() => null))
  else running.get(m.id)?.abort()
}
try { core.probe(); post({ t: 'ready', ok: true }) } catch { post({ t: 'ready', ok: false }) }
