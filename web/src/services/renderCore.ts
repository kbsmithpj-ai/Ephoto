/** Background renderer: runs in a worker (renderWorker.ts), or on the main thread when the browser can't do WebGL2 there. DOM-free apart from canvas creation. */
import { api } from '../api/client'
import type { EngineX } from '../engine'
import { createEngine } from '../engine'
import { getLookLut } from '../looks'
import type { EditParams } from '../types/edits'
import type { AiMask, ExportSettings, Photo, PhotoInfo, PixelLevel, PixelSource } from '../types/models'
import { activeHeals, aiNeeds, ensureLook } from './resources'

export interface ExportJob { photoId: string; edit: EditParams; settings: ExportSettings; seq: number }
export type ExportResult = { path: string; bytes: number; skipped: boolean }
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas
const THUMB_LONG = 1024

const makeCanvas = (w = 1, h = 1): AnyCanvas => { if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h); const c = document.createElement('canvas'); c.width = w; c.height = h; return c }
const bitmapData = (r: { width: number; height: number; data: Uint8ClampedArray }) => new ImageData(r.data as unknown as Uint8ClampedArray<ArrayBuffer>, r.width, r.height)
class Lru<T> {
  private m = new Map<string, T>()
  constructor(private n: number) {}
  get(k: string): T | undefined { const v = this.m.get(k); if (v !== undefined) { this.m.delete(k); this.m.set(k, v) } return v }
  set(k: string, v: T): void { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.n) this.m.delete(this.m.keys().next().value!) }
}

/** an engine that remembers which photo and level it holds, and brings heals and masks along */
class Lane {
  private engine: EngineX | null = null
  private at = ''; private heals = ''
  constructor(private masks: Lru<AiMask>) {}
  get(): EngineX {
    if (!this.engine) {
      const c = makeCanvas(); this.engine = createEngine(c); this.engine.setLookResolver(getLookLut)
      c.addEventListener('webglcontextlost', () => { this.at = this.heals = '' })
    }
    return this.engine
  }
  async prepare(info: PhotoInfo, level: PixelLevel, pixels: () => Promise<PixelSource>, edits: EditParams[], signal?: AbortSignal): Promise<EngineX> {
    const e = this.get(), key = `${info.id}:${level}`
    if (this.at !== key || !e.hasLevel()) { const px = await pixels(); signal?.throwIfAborted(); this.at = ''; e.setPhoto(info, px); this.at = key; this.heals = '' }
    for (const ed of edits) for (const n of aiNeeds(ed)) if (!e.hasAiMask(n.key)) {
      const k = `${info.id}/${n.key}`
      let m = this.masks.get(k)
      if (!m) this.masks.set(k, (m = await api.aiMask(info.id, n.kind, n.point, signal)))
      e.setAiMask(n.key, m)
    }
    await Promise.all(edits.map((ed) => ensureLook(ed.look?.id ?? '').catch(() => {})))
    signal?.throwIfAborted()
    return e
  }
  async heal(info: PhotoInfo, level: PixelLevel, edit: EditParams, signal?: AbortSignal): Promise<void> {
    const ops = activeHeals(edit), key = ops.length ? JSON.stringify(ops) : ''
    if (key === this.heals) return
    this.get().setPatches(ops.length ? (await api.heal(info.id, ops, level, signal)).patches : [], level); this.heals = key
  }
  /** free the GPU: used after exports so a finished batch doesn't sit on a gigabyte */
  close(): void { this.engine?.dispose(); this.engine = null; this.at = this.heals = '' }
}

export class RenderCore {
  private masks = new Lru<AiMask>(6)
  private light = new Lane(this.masks); private heavy = new Lane(this.masks)
  private infos = new Lru<PhotoInfo>(64); private small = new Lru<PixelSource>(8)
  private thumbs = new Map<string, EditParams>()
  private urgent: (() => Promise<void>)[] = []; private exports: { job: ExportJob; run: () => Promise<void> }[] = []
  private lightBusy = false; private heavyBusy = false
  private waiters: (() => void)[] = []
  private closeTimer: ReturnType<typeof setTimeout> | undefined
  /** a thumbnail was stored; the record has a new thumbRev */
  onPhoto: (p: Photo) => void = () => {}

  /** throws when WebGL2 is missing here */
  probe(): void { this.light.get() }

  /** null forgets a queued thumbnail (the photo was reset) */
  thumb(photoId: string, edit: EditParams | null): void { this.thumbs.delete(photoId); if (edit) { this.thumbs.set(photoId, edit); void this.pumpLight() } }
  previews(photoId: string, edits: EditParams[], longEdge: number, signal?: AbortSignal): Promise<ImageBitmap[]> {
    return new Promise((ok, fail) => {
      this.urgent.push(async () => {
        try {
          signal?.throwIfAborted()
          const out: ImageBitmap[] = [], info = await this.info(photoId, signal), level: PixelLevel = longEdge > 1100 ? 'preview' : 'small'
          const e = await this.light.prepare(info, level, () => this.pixels(photoId, level, signal), edits, signal)
          for (const ed of edits) {
            await this.light.heal(info, level, ed, signal); signal?.throwIfAborted()
            out.push(await createImageBitmap(bitmapData(e.renderToRGBA(ed, longEdge))))
          }
          ok(out)
        } catch (x) { fail(x) }
      })
      void this.pumpLight()
    })
  }
  export(job: ExportJob, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<ExportResult> {
    return new Promise((ok, fail) => {
      this.exports.push({ job, run: async () => { try { ok(await this.runExport(job, onProgress, signal)) } catch (x) { fail(x) } } })
      void this.pumpHeavy()
    })
  }
  idle(): Promise<void> { return this.thumbs.size || this.lightBusy ? new Promise((r) => this.waiters.push(r)) : Promise.resolve() }

  // ---------------------------------------------------------------- previews and thumbnails
  private async pumpLight(): Promise<void> {
    if (this.lightBusy) return
    this.lightBusy = true
    try {
      for (;;) {
        const u = this.urgent.shift()
        if (u) { await u(); continue }
        const t = this.thumbs.entries().next()
        if (t.done) break
        this.thumbs.delete(t.value[0])
        try { await this.runThumb(t.value[0], t.value[1]) } catch (e) { console.warn('Thumbnail not updated', e) }
      }
    } finally { this.lightBusy = false; for (const w of this.waiters.splice(0)) w() }
  }
  private async runThumb(id: string, edit: EditParams): Promise<void> {
    const info = await this.info(id), c = edit.crop, level: PixelLevel = c && Math.max(c.w, c.h) < 0.75 ? 'preview' : 'small'
    const e = await this.light.prepare(info, level, () => this.pixels(id, level), [edit])
    await this.light.heal(info, level, edit)
    if (this.thumbs.has(id)) return // a newer edit is already waiting
    const r = e.renderToRGBA(edit, THUMB_LONG), size = e.outputSize(edit), cv = makeCanvas(r.width, r.height)
    const x = cv.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
    x.putImageData(bitmapData(r), 0, 0)
    const blob = 'convertToBlob' in cv ? await cv.convertToBlob({ type: 'image/jpeg', quality: 0.88 }) : await new Promise<Blob>((ok, no) => cv.toBlob((b) => (b ? ok(b) : no(new Error('Could not make the thumbnail'))), 'image/jpeg', 0.88))
    if (this.thumbs.has(id)) return
    this.onPhoto(await api.putThumb(id, blob, size.width / size.height))
  }
  private async info(id: string, signal?: AbortSignal): Promise<PhotoInfo> { let i = this.infos.get(id); if (!i) this.infos.set(id, (i = await api.info(id, signal))); return i }
  private async pixels(id: string, level: PixelLevel, signal?: AbortSignal): Promise<PixelSource> {
    if (level !== 'small') return api.pixels(id, level, signal)
    let p = this.small.get(id)
    if (!p) this.small.set(id, (p = await api.pixels(id, level, signal)))
    return p
  }

  // ---------------------------------------------------------------- export: one full-size photo on the GPU at a time
  private nextFull: { id: string; px: Promise<PixelSource> } | null = null
  private async pumpHeavy(): Promise<void> {
    if (this.heavyBusy) return
    this.heavyBusy = true; clearTimeout(this.closeTimer)
    for (let j = this.exports.shift(); j; j = this.exports.shift()) await j.run()
    this.heavyBusy = false
    this.closeTimer = setTimeout(() => { if (!this.heavyBusy) { this.heavy.close(); this.nextFull = null } }, 4000)
  }
  private async runExport({ photoId: id, edit, settings, seq }: ExportJob, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<ExportResult> {
    signal?.throwIfAborted(); onProgress?.(0)
    const info = await this.info(id, signal), ready = this.nextFull?.id === id ? this.nextFull.px : null, fetchFull = () => api.pixels(id, 'full', signal)
    this.nextFull = null
    const e = await this.heavy.prepare(info, 'full', () => (ready ? ready.catch(fetchFull) : fetchFull()), [edit], signal)
    // this photo is on the GPU: start decoding the next one
    const next = this.exports.find((j) => j.job.photoId !== id)?.job.photoId
    if (next) { const px = api.pixels(next, 'full'); px.catch(() => {}); this.nextFull = { id: next, px } }
    await this.heavy.heal(info, 'full', edit, signal); onProgress?.(0.3)
    const r = await e.renderExport(edit, settings, (f) => onProgress?.(0.3 + 0.5 * f), signal)
    signal?.throwIfAborted()
    const out = await api.exportImage({ photoId: id, settings, seq, ...r })
    onProgress?.(1)
    return out
  }
}
