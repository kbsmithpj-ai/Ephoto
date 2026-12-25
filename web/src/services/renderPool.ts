import type { EditParams } from '../types/edits'
import type { ExportSettings } from '../types/models'

/**
 * Background GPU rendering in a worker with its own Engine (OffscreenCanvas), so batch work
 * never blocks the editor. STUB - implemented by the engine workstream; keep this interface.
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
export const renderPool: RenderPool = {
  thumb() {}, previews: async () => [], export: async () => { throw new Error('not implemented') }, idle: async () => {},
}
