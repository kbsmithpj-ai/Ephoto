/**
 * EditorSession: everything between the Develop UI and the GPU engine for ONE canvas.
 *
 *   const s = new EditorSession(canvas)           // throws a plain-language Error when WebGL2 is unavailable
 *   s.onState = (st) => ...                       // loading level, busy flags, error
 *   s.onHealSources = (photoId, sources) => ...   // store server-chosen heal sources in the edit (commit: false)
 *   s.onFrame = () => ...                         // after every painted frame: update histogram (throttle it), overlays
 *   s.load(info)                                  // streams 'preview' pixels; call once per photo
 *   s.requestRender(edit, view, opts)             // call on every edit / view change; coalesced to one paint per animation frame
 *   s.wantFull(true)                              // when zoom > what the preview can show (see needsFull); loads 26 MP in the background
 *   s.histogram(); s.pick(x, y)                   // use the last requested edit + view
 *   s.engine.canvasToSource(edit, view, x, y)     // coordinate mapping for overlays
 *   s.dispose()
 *
 * The session itself: fetches heal patches when edit.heals change (debounced), fetches AI masks used by edit.masks,
 * loads user LUTs, repaints when any of those arrive, and recovers from a lost GPU context.
 * The caller only sets canvas.style size; `view.width/height` (device px) sets the backing size during render.
 * x / y everywhere are canvas device px (CSS px * devicePixelRatio), origin top left.
 */
import { api } from '../api/client'
import type { EngineX, Histogram, RenderOptions, ViewState } from '../engine'
import { createEngine } from '../engine'
import { getLookLut } from '../looks'
import { aiMaskCache } from '../state/develop'
import type { EditParams, HealOp } from '../types/edits'
import type { PhotoInfo, PixelLevel } from '../types/models'
import { activeHeals, aiNeeds, ensureLook, isAbort, missingLook } from './resources'

export interface SessionState {
  photoId: string | null
  /** resolution currently on the GPU; null until the first pixels arrive */
  level: PixelLevel | null
  /** pixels: first pixels still loading; full: 26 MP load in flight; heal / mask: server is computing */
  busy: { pixels: boolean; full: boolean; heal: boolean; mask: boolean }
  error: string | null
}

const PREVIEW_LONG = 2560
const HEAL_DEBOUNCE = 90
const healKey = (ops: HealOp[], level: string) => (ops.length ? level + JSON.stringify(ops) : '')
const text = (e: unknown) => (e as Error)?.message || 'Something went wrong'

export class EditorSession {
  readonly engine: EngineX
  onState: ((s: SessionState) => void) | null = null
  /** heals whose source was null in the edit and has now been chosen by the server; null = no good source found */
  onHealSources: ((photoId: string, sources: Record<string, { dx: number; dy: number } | null>) => void) | null = null
  onFrame: (() => void) | null = null
  state: SessionState = { photoId: null, level: null, busy: { pixels: false, full: false, heal: false, mask: false }, error: null }

  private info: PhotoInfo | null = null
  private abort = new AbortController()
  private full = false
  private req: { edit: EditParams; view: ViewState; opts?: RenderOptions } | null = null
  private raf = 0
  private dead = false
  /** heal request that matches what is on the GPU, and the one in flight */
  private healDone = ''; private healWant = ''
  private healTimer: ReturnType<typeof setTimeout> | undefined
  private healAbort: AbortController | null = null
  private masksBusy = new Set<string>(); private masksFailed = new Set<string>(); private looksFailed = new Set<string>()

  constructor(readonly canvas: HTMLCanvasElement) {
    this.engine = createEngine(canvas)
    this.engine.setLookResolver(getLookLut)
    canvas.addEventListener('webglcontextrestored', this.onRestored)
  }

  // ---------------------------------------------------------------- photo
  /** start a photo (aborts whatever the previous one was loading). Safe to call again with the same info: no-op */
  load(info: PhotoInfo): void {
    if (this.dead || this.info?.id === info.id) return
    this.abort.abort(); this.abort = new AbortController(); this.stopHeal()
    this.info = info; this.full = false; this.req = null
    this.healDone = this.healWant = ''; this.masksBusy.clear(); this.masksFailed.clear()
    this.state = { photoId: info.id, level: null, busy: { pixels: true, full: false, heal: false, mask: false }, error: null }
    this.emit()
    void this.loadPreview(info, this.abort.signal)
  }
  private async loadPreview(info: PhotoInfo, signal: AbortSignal): Promise<void> {
    this.patch({ error: null }, { pixels: true })
    try {
      const px = await api.pixels(info.id, 'preview', signal)
      if (signal.aborted || this.dead) return
      this.engine.setPhoto(info, px)
      for (const [k, m] of aiMaskCache) if (k.startsWith(info.id + '/')) this.engine.setAiMask(k.slice(info.id.length + 1), m)
      this.patch({ level: px.level }, { pixels: false })
      this.renderNow()
      if (this.full) void this.loadFull(info, signal)
    } catch (e) { if (!signal.aborted && !isAbort(e)) this.patch({ error: text(e) }, { pixels: false }) }
  }
  private async loadFull(info: PhotoInfo, signal: AbortSignal): Promise<void> {
    if (this.state.busy.full || this.state.level === 'full' || !this.state.level) return
    this.patch({}, { full: true })
    try {
      const px = await api.pixels(info.id, 'full', signal)
      if (signal.aborted || this.dead) return
      // hand the pixels to the GPU over several frames so sliders and panning stay smooth
      const step = this.engine.beginSource(px)
      await new Promise<void>((done) => {
        const tick = () => { if (signal.aborted || this.dead) return done(); const t = performance.now(); let end = false; do end = step(); while (!end && performance.now() - t < 6); if (end) done(); else requestAnimationFrame(tick) }
        requestAnimationFrame(tick)
      })
      if (signal.aborted || this.dead) return
      this.patch({ level: this.engine.hasLevel() }, { full: false })
      this.renderNow()
    } catch (e) { if (!signal.aborted && !isAbort(e)) { this.full = false; this.patch({ error: text(e) }, { full: false }) } }
  }
  /** load full resolution now, or allow dropping back. Sticky per photo; cheap to call on every view change */
  wantFull(on: boolean): void { if (on === this.full || this.dead) return; this.full = on; if (on && this.info) void this.loadFull(this.info, this.abort.signal) }
  /** true when this view shows more detail than the preview pixels have */
  needsFull(view: ViewState): boolean { const i = this.info; return !!i && view.zoom * Math.max(i.width, i.height) > PREVIEW_LONG * 1.05 }

  // ---------------------------------------------------------------- painting
  requestRender(edit: EditParams, view: ViewState, opts?: RenderOptions): void {
    if (this.dead) return
    this.req = { edit, view, opts }
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.renderNow() })
  }
  /** paint immediately with the last requested arguments */
  renderNow(): void {
    if (this.dead || !this.req || !this.state.level) return
    const { edit, view, opts } = this.req
    this.resources(edit)
    try { this.engine.render(edit, view, opts) } catch (e) { this.patch({ error: text(e) }, {}); return }
    this.onFrame?.()
  }
  histogram(): Histogram | null { return this.req && this.state.level ? this.engine.histogram(this.req.edit) : null }
  pick(x: number, y: number): { linear: [number, number, number]; rgb: [number, number, number] } | null { return this.req && this.state.level ? this.engine.pick(this.req.edit, this.req.view, x, y, this.req.opts) : null }

  /** fetch whatever this edit needs and does not have yet */
  private resources(edit: EditParams): void {
    const info = this.info
    if (!info) return
    // ---- heals
    const ops = activeHeals(edit), level = this.state.level ?? 'preview', key = healKey(ops, level)
    if (key !== this.healWant) {
      this.healWant = key; clearTimeout(this.healTimer)
      if (!key) { this.stopHeal(); this.healDone = ''; this.engine.setPatches([], level); this.patch({}, { heal: false }) }
      else if (key === this.healDone) { this.healAbort?.abort(); this.patch({}, { heal: false }) }
      else { this.patch({}, { heal: true }); this.healTimer = setTimeout(() => void this.fetchHeals(info, ops, level, key), HEAL_DEBOUNCE) }
    }
    // ---- AI masks
    for (const n of aiNeeds(edit)) {
      if (this.engine.hasAiMask(n.key) || this.masksBusy.has(n.key) || this.masksFailed.has(n.key)) continue
      const hit = aiMaskCache.get(`${info.id}/${n.key}`)
      if (hit) { this.engine.setAiMask(n.key, hit); continue }
      this.masksBusy.add(n.key); this.patch({}, { mask: true })
      const signal = this.abort.signal
      api.aiMask(info.id, n.kind, n.point, signal).then((m) => {
        aiMaskCache.set(`${info.id}/${n.key}`, m)
        if (signal.aborted) return
        this.masksBusy.delete(n.key); this.engine.setAiMask(n.key, m); this.patch({}, { mask: this.masksBusy.size > 0 }); this.repaint()
      }).catch((e) => { if (signal.aborted || isAbort(e)) return; this.masksBusy.delete(n.key); this.masksFailed.add(n.key); this.patch({ error: text(e) }, { mask: this.masksBusy.size > 0 }) })
    }
    // ---- user LUT
    const lut = missingLook(edit.look?.id ?? '')
    if (lut && !this.looksFailed.has(lut)) { this.looksFailed.add(lut); ensureLook(lut).then(() => { this.looksFailed.delete(lut); this.repaint() }).catch((e) => this.patch({ error: `This photo uses a LUT that can’t be loaded. ${text(e)}` }, {})) }
  }
  private async fetchHeals(info: PhotoInfo, ops: HealOp[], level: PixelLevel, key: string): Promise<void> {
    this.healAbort?.abort()
    const ac = (this.healAbort = new AbortController())
    try {
      const r = await api.heal(info.id, ops, level, ac.signal)
      if (ac.signal.aborted || this.dead || this.info !== info) return
      this.engine.setPatches(r.patches, level)
      const chosen: Record<string, { dx: number; dy: number } | null> = {}
      const filled = ops.map((o) => { if (o.source || !(o.id in r.sources)) return o; chosen[o.id] = r.sources[o.id]; return r.sources[o.id] ? { ...o, source: r.sources[o.id] } : o })
      // the UI will store the chosen sources, which changes the edit but not the picture: recognise that state as done
      this.healDone = healKey(filled, level)
      if (this.healWant === key) this.healWant = this.healDone
      this.patch({}, { heal: false })
      // report before repainting, so the next frame already compares against the filled-in edit
      if (Object.keys(chosen).length) this.onHealSources?.(info.id, chosen)
      this.repaint()
    } catch (e) { if (!ac.signal.aborted && !isAbort(e) && !this.dead) this.patch({ error: text(e) }, { heal: false }) }
  }
  private stopHeal(): void { clearTimeout(this.healTimer); this.healAbort?.abort(); this.healAbort = null }
  private repaint(): void { if (this.req) this.requestRender(this.req.edit, this.req.view, this.req.opts) }

  /** clear the error and retry failed loads */
  retry(): void {
    if (!this.info || this.dead) return
    this.masksFailed.clear(); this.looksFailed.clear(); this.healWant = ''
    this.patch({ error: null }, {})
    if (!this.state.level && !this.state.busy.pixels) void this.loadPreview(this.info, this.abort.signal); else this.repaint()
  }
  private onRestored = (): void => {
    // the engine repaints from its preview copy; full resolution has to be sent again
    const info = this.info
    if (!info || this.dead) return
    this.healWant = this.healDone = ''
    const level = this.engine.hasLevel()
    this.patch({ level }, { full: false })
    if (!level) void this.loadPreview(info, this.abort.signal); else { this.renderNow(); if (this.full) void this.loadFull(info, this.abort.signal) }
  }
  private patch(p: Partial<SessionState>, busy: Partial<SessionState['busy']>): void {
    const s = this.state, b = { ...s.busy, ...busy }
    if (Object.keys(p).every((k) => p[k as keyof SessionState] === s[k as keyof SessionState]) && (Object.keys(b) as (keyof typeof b)[]).every((k) => b[k] === s.busy[k])) return
    this.state = { ...s, ...p, busy: b }; this.emit()
  }
  private emit(): void { this.onState?.(this.state) }
  dispose(): void {
    if (this.dead) return
    this.dead = true; this.abort.abort(); this.stopHeal(); if (this.raf) cancelAnimationFrame(this.raf)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    this.engine.dispose()
  }
}
