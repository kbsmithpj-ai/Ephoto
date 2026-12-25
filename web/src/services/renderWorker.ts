/** Worker entry: message plumbing around RenderCore. Protocol is private to renderPool.ts. */
import type { EditParams } from '../types/edits'
import type { ExportSettings, Photo } from '../types/models'
import type { ExportResult } from './renderCore'
import { RenderCore } from './renderCore'

/** work that is answered with done or fail; the arguments are those of the RenderCore method without its callbacks */
export type Call = { t: 'previews'; args: [string, EditParams[], number] } | { t: 'export'; args: [string, EditParams, ExportSettings, number] } | { t: 'idle'; args: [] }
export type ToWorker = (Call & { id: number }) | { t: 'thumb'; args: [string, EditParams | null] } | { t: 'cancel'; id: number }
export type FromWorker =
  | { t: 'ready'; ok: boolean } | { t: 'photo'; photo: Photo } | { t: 'progress'; id: number; f: number }
  | { t: 'done'; id: number; result: ImageBitmap[] | ExportResult | void } | { t: 'fail'; id: number; name: string; message: string }

const post = (m: FromWorker, move: Transferable[] = []) => (self as unknown as { postMessage(m: FromWorker, t: Transferable[]): void }).postMessage(m, move)
const core = new RenderCore(), running = new Map<number, AbortController>()
core.onPhoto = (photo) => post({ t: 'photo', photo })
const run = (m: Call & { id: number }, { signal }: AbortController): Promise<ImageBitmap[] | ExportResult | void> =>
  m.t === 'previews' ? core.previews(...m.args, signal) : m.t === 'export' ? core.export(...m.args, (f) => post({ t: 'progress', id: m.id, f }), signal) : core.idle()
self.onmessage = ({ data: m }: MessageEvent<ToWorker>) => {
  if (m.t === 'thumb') return core.thumb(...m.args)
  if (m.t === 'cancel') return running.get(m.id)?.abort()
  const id = m.id, ac = new AbortController(); running.set(id, ac)
  void run(m, ac).then((result) => post({ t: 'done', id, result }, Array.isArray(result) ? result : []), (e: Error) => post({ t: 'fail', id, name: e?.name ?? 'Error', message: e?.message ?? String(e) })).finally(() => running.delete(id))
}
try { core.probe(); post({ t: 'ready', ok: true }) } catch { post({ t: 'ready', ok: false }) }
