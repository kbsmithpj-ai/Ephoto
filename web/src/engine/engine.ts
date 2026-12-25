/** The Engine: owns the WebGL2 context, the photo, and a few render graphs (editor, before, thumbnails, histogram, picker). */
import { getLookLut } from '../looks'
import type { EditParams } from '../types/edits'
import { defaultEdit } from '../types/edits'
import type { AiMask, ExportSettings, HealPatch, PhotoInfo, PixelLevel, PixelSource } from '../types/models'
import { Gpu } from './gl'
import type { Tex } from './gl'
import type { Frame } from './geometry'
import { Geometry, geometryKey, LENS_R, viewFrame, viewOrigin } from './geometry'
import type { LookRef } from './graph'
import { Graph, outLuma, reach } from './graph'
import { MaskStore } from './masks'
import type { OutSpace } from './math'
import { clamp, num, TAB_W, unrollTable } from './math'
import { Source } from './source'
import type { Histogram, LookLut, Picked, Picture, RenderOptions, ViewState } from './types'

const TILE = 2048
const nextTask = (): Promise<void> => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r() }; c.port2.postMessage(0) })

const GRAIN = 512
let grainCache: Float32Array | undefined
/** seeded film grain: rg = fine and clumped luminance noise, ba = colour noise; unit variance, tileable */
function grainPixels(): Float32Array {
  if (grainCache) return grainCache
  const n = GRAIN, wrap = n - 1
  let s = 0x9e3779b9
  const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296 }
  const white = () => { const a = new Float32Array(n * n); for (let i = 0; i < a.length; i += 2) { const r = Math.sqrt(-2 * Math.log(rnd() + 1e-9)), t = 6.2831853 * rnd(); a[i] = r * Math.cos(t); a[i + 1] = r * Math.sin(t) } return a }
  const blur = (a: Float32Array, sigma: number) => {
    const R = Math.ceil(sigma * 3), k = Float64Array.from({ length: 2 * R + 1 }, (_, i) => Math.exp(-0.5 * ((i - R) / sigma) ** 2))
    let src = a
    for (const [dx, dy] of [[1, 0], [0, 1]]) { const o = new Float32Array(n * n); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { let v = 0; for (let i = -R; i <= R; i++) v += k[i + R] * src[((y + dy * i) & wrap) * n + ((x + dx * i) & wrap)]; o[y * n + x] = v } src = o }
    return src
  }
  const unit = (a: Float32Array) => { let m = 0, v = 0; for (const x of a) m += x; m /= a.length; for (const x of a) v += (x - m) ** 2; v = 1 / Math.sqrt(v / a.length); return a.map((x) => (x - m) * v) }
  const [f1, f2, f3, c1, c2] = [0.62, 1.25, 2.6, 1.1, 1.1].map((sigma) => unit(blur(white(), sigma)))
  const o = new Float32Array(n * n * 4)
  for (let i = 0; i < n * n; i++) { o[i * 4] = 0.9 * f1[i] + 0.44 * f2[i]; o[i * 4 + 1] = 0.55 * f1[i] + 0.68 * f2[i] + 0.48 * f3[i]; o[i * 4 + 2] = c1[i]; o[i * 4 + 3] = c2[i] }
  return (grainCache = o)
}

/** output pixel size for an export resize setting */
export function exportSize(w: number, h: number, r: ExportSettings['resize']): { width: number; height: number } {
  const v = num(r.value), L = Math.max(w, h), M = Math.min(w, h)
  let k = 1
  if (r.mode === 'longEdge' && v > 0) k = v / L
  else if (r.mode === 'shortEdge' && v > 0) k = v / M
  else if (r.mode === 'megapixels' && v > 0) k = Math.sqrt(v * 1e6 / (w * h))
  else if (r.mode === 'fit' && v > 0) k = Math.min(v / w, (num(r.value2) || v) / h)
  if (r.noUpscale) k = Math.min(1, k)
  k = clamp(k, 1 / L, 30000 / L)
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) }
}

/**
 * One WebGL2 context bound to one canvas (HTML or Offscreen). DOM-free so it runs in workers.
 * All methods synchronous unless noted. Never throws on odd edit values; clamps.
 */
export class Engine {
  private gl: WebGL2RenderingContext
  private gpu!: Gpu
  private info: PhotoInfo | null = null
  private src: Source | null = null
  /** pixels on their way to the GPU */
  private upload: ReturnType<typeof Source.create> | null = null
  /** last non-full pixels, kept on the CPU so a lost GPU context can repaint at once */
  private keep: PixelSource | null = null
  private masks: MaskStore | null = null
  private aiData = new Map<string, AiMask>()
  private patches: { list: HealPatch[]; level: PixelLevel } | null = null
  private graphs!: Record<'main' | 'before' | 'aux' | 'hist' | 'pick', Graph>
  /** LUTs on the GPU, least recently used first */
  private looks = new Map<string, { data: LookLut; lut: Tex }>()
  private grain: Tex | null = null
  private space: OutSpace = 'srgb'
  private lost = false; private dead = false
  private geoCache: Geometry[] = []

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = (canvas as HTMLCanvasElement).getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' }) as WebGL2RenderingContext | null
    if (!gl) throw new Error('This browser or graphics driver has no WebGL2, which Ephoto needs')
    this.gl = gl
    canvas.addEventListener('webglcontextlost', this.onLost)
    canvas.addEventListener('webglcontextrestored', this.onRestored)
    this.init()
  }
  private init(): void {
    const g = (this.gpu = new Gpu(this.gl)), wide = typeof matchMedia === 'function' && matchMedia('(color-gamut: p3)').matches
    this.space = 'srgb'
    if (wide && 'drawingBufferColorSpace' in this.gl) { try { this.gl.drawingBufferColorSpace = 'display-p3'; if (this.gl.drawingBufferColorSpace === 'display-p3') this.space = 'display-p3' } catch { /* stay in sRGB */ } }
    this.graphs = { main: new Graph(g), before: new Graph(g), aux: new Graph(g), hist: new Graph(g), pick: new Graph(g) }
    // start compiling the big shaders right away
    for (const k of ['GEO', 'MAIN', 'FINAL', 'FINE_H', 'FINE_V', 'NR_CPACK', 'NR_CHROMA', 'NR_COMBINE'] as const) g.prog(k)
  }
  private onLost = (e: Event): void => { e.preventDefault(); this.lost = true }
  private onRestored = (): void => {
    if (this.dead) return
    // everything made with the old context is gone already: forget it rather than free it
    this.lost = false; this.looks.clear(); this.masks = this.src = this.grain = this.upload = null; this.init()
    if (this.info) {
      this.masks = new MaskStore(this.gpu, this.info.width, this.info.height)
      for (const [k, m] of this.aiData) this.masks.setAi(k, m)
      if (this.keep) this.sourceNow(this.keep)
    }
  }
  /** something is loaded and the GPU is there to draw it */
  private get ready(): boolean { return !!this.src && !this.lost && !this.dead }

  // ---------------------------------------------------------------- photo
  /** new photo: drops previous textures */
  setPhoto(info: PhotoInfo, src: PixelSource): void {
    this.info = info; this.keep = null; this.patches = null; this.aiData.clear(); this.geoCache = []
    if (this.lost) { if (src.level !== 'full') this.keep = src; return }
    this.src?.dispose(); this.src = null; this.masks?.dispose()
    for (const g of [this.graphs.before, this.graphs.aux, this.graphs.pick, this.graphs.hist]) g.release()
    this.masks = new MaskStore(this.gpu, info.width, info.height)
    this.sourceNow(src)
  }
  private flat(): boolean { return !this.info?.camToWork }
  private sourceNow(src: PixelSource): void { const step = this.beginSource(src); while (!step()); }
  /**
   * Swap in a different resolution of the same photo (keeps everything else), uploading a few milliseconds at a time:
   * call the returned function once per frame until it returns true. An upload that is still under way is dropped.
   */
  beginSource(src: PixelSource): () => boolean {
    const info = this.info
    if (!info || this.dead) return () => true
    if (src.level !== 'full') this.keep = src
    if (this.lost) return () => true
    this.upload?.return(undefined as never)
    const it = (this.upload = Source.create(this.gpu, src, info.width, info.height, this.flat(), unrollTable()))
    return () => {
      if (this.lost || this.upload !== it) return true
      const r = it.next()
      if (!r.done) return false
      this.upload = null
      this.src?.dispose(); this.src = r.value
      if (this.patches) this.src.setPatches(this.patches.list, this.patches.level)
      return true
    }
  }
  hasLevel(): PixelLevel | null { return this.src?.level ?? null }
  setPatches(list: HealPatch[], level: PixelLevel): void { this.patches = { list, level }; if (!this.lost) this.src?.setPatches(list, level) }
  /** key = aiMaskKey(kind, point) */
  setAiMask(key: string, m: AiMask): void { this.aiData.set(key, m); if (!this.lost) this.masks?.setAi(key, m) }
  hasAiMask(key: string): boolean { return this.aiData.has(key) }

  // ---------------------------------------------------------------- looks
  private look(id: string): LookRef | null {
    const data = getLookLut(id), hit = this.looks.get(id)
    if (!data) return null
    let lut = hit?.lut
    this.looks.delete(id)
    if (!lut || hit?.data !== data) {
      this.gpu.free(lut)
      if (this.looks.size >= 8) { const [old, x] = this.looks.entries().next().value!; this.gpu.free(x.lut); this.looks.delete(old) }
      const px = new Float32Array(data.size ** 3 * 4)
      for (let i = 0, j = 0; i < px.length; i += 4) { px[i] = data.data[j++]; px[i + 1] = data.data[j++]; px[i + 2] = data.data[j++]; px[i + 3] = 1 }
      lut = this.gpu.lut(data.size, px)
    }
    this.looks.set(id, { data, lut })
    return { id, lut }
  }
  private resolve(edit: EditParams): { look: LookRef; standard: LookRef } {
    // files that are already rendered get an exact round trip as their "standard"
    const flat = this.flat(), standard = flat ? { id: 'standard', lut: null } : this.look('standard')!
    let id = String(edit.look?.id ?? 'auto')
    if (id === 'auto') id = flat ? 'standard' : this.info!.filmSimulation || 'standard'
    return { look: (id !== 'standard' && this.look(id)) || standard, standard }
  }

  // ---------------------------------------------------------------- geometry
  private geometry(edit: EditParams, ignoreCrop = false): Geometry {
    const i = this.info!, key = geometryKey(i.width, i.height, edit, i.lens, ignoreCrop)
    let g = this.geoCache.find((x) => x.key === key)
    if (!g) { g = new Geometry(i.width, i.height, edit, i.lens, ignoreCrop); this.geoCache = [g, ...this.geoCache.slice(0, 5)] }
    return g
  }
  /** output size in full-res px after crop/turns */
  outputSize(edit: EditParams, o?: RenderOptions): { width: number; height: number } { return this.info ? this.geometry(edit, o?.ignoreCrop).size() : { width: 0, height: 0 } }
  /** coordinate mapping for overlays; canvas px <-> source space 0..1. null if outside the invertible area */
  canvasToSource(edit: EditParams, v: ViewState, x: number, y: number, o?: RenderOptions): [number, number] | null {
    if (!this.info) return null
    const g = this.geometry(edit, o?.ignoreCrop), [ix, iy] = viewOrigin(g, v)
    return g.outToSource((x - ix) / v.zoom, (y - iy) / v.zoom)
  }
  sourceToCanvas(edit: EditParams, v: ViewState, x: number, y: number, o?: RenderOptions): [number, number] | null {
    if (!this.info) return null
    const g = this.geometry(edit, o?.ignoreCrop), p = g.sourceToOut(x, y), [ix, iy] = viewOrigin(g, v)
    return p && [p[0] * v.zoom + ix, p[1] * v.zoom + iy]
  }

  // ---------------------------------------------------------------- rendering
  private beforeOf(e: EditParams): EditParams { return { ...defaultEdit(), lens: e.lens, transform: e.transform, orient: e.orient, crop: e.crop } }
  private run(g: Graph, edit: EditParams, geo: Geometry, frame: Frame, alloc: [number, number], heals = true): void {
    this.src!.heal(heals)
    const grain = num(edit.effects.grain.amount) > 0 ? (this.grain ??= this.gpu.tex(GRAIN, GRAIN, 'rgba16f', { levels: 10, repeat: true, data: grainPixels() })) : null
    g.run({ info: this.info!, src: this.src!, masks: this.masks!, geo, frame, edit, ...this.resolve(edit), grain, alloc })
  }
  render(edit: EditParams, v: ViewState, o: RenderOptions = {}): void {
    if (this.lost || this.dead) return
    const W = Math.max(1, Math.round(v.width)), H = Math.max(1, Math.round(v.height)), { main, before } = this.graphs
    if (this.canvas.width !== W) this.canvas.width = W
    if (this.canvas.height !== H) this.canvas.height = H
    const geo = this.src && v.zoom > 0 ? this.geometry(edit, o.ignoreCrop) : null, frame = geo && viewFrame(geo, { ...v, width: W, height: H })
    if (!geo || !frame) return this.gpu.clear(null)
    // the photo as it was left of x, as edited from there on
    const split = !o.before && typeof o.split === 'number' ? clamp(o.split, 0, 1) : null, x = o.before ? W : Math.round((split ?? 0) * W), base = { canvasH: H, out: null, space: this.space, levels: 255 }, sharpenMask = o.debug === 'sharpenMask'
    if (o.before || split) this.run(before, this.beforeOf(edit), geo, frame, [W, H], false); else before.release()
    if (!o.before && split !== 1) { main.wantFine = sharpenMask; this.run(main, edit, geo, frame, [W, H]) }
    this.gpu.clear(null)
    if (o.before) before.finish({ ...base, clip: o.clipping })
    else if (x > 0) before.finish({ ...base, scissor: [0, 0, x, H] })
    if (x < W) main.finish({ ...base, clip: o.clipping, spot: o.spotView?.threshold, sharpenMask, overlay: o.maskOverlay?.maskId, scissor: split === null ? undefined : [x, 0, W - x, H] })
  }

  /** the finished photo as 8-bit sRGB */
  private offscreen(g: Graph, edit: EditParams, long: number): Picture {
    const geo = this.geometry(edit), k = Math.max(1, Math.round(long)) / Math.max(geo.outW, geo.outH), width = Math.max(1, Math.round(geo.outW * k)), height = Math.max(1, Math.round(geo.outH * k))
    this.run(g, edit, geo, { w: width, h: height, ox: 0, oy: 0, s: k, x0: 0, y0: 0 }, [width, height])
    const t = this.gpu.tex(width, height, 'rgba8', { linear: false }), data = new Uint8ClampedArray(width * height * 4)
    g.finish({ out: t, space: 'srgb', levels: 255 })
    // a plain view of the same bytes: not every browser reads into a clamped array
    this.gpu.read(t, [0, 0, width, height], new Uint8Array(data.buffer)); this.gpu.free(t)
    return { width, height, data }
  }
  /** render the finished photo to 8-bit sRGB RGBA at the given long edge (thumbnails, preset previews). Throws when the GPU is not available */
  renderToRGBA(edit: EditParams, longEdge: number): Picture {
    const r = this.ready ? this.offscreen(this.graphs.aux, edit, Math.min(longEdge, this.gpu.maxTexture)) : null
    // a context lost on the way reads back as black: never hand that on as the photo
    if (!r || this.gl.isContextLost()) throw new Error('The graphics driver reset')
    return r
  }
  /** histogram of the whole cropped output, computed at low res. Call after render; cheap enough for ~15 Hz */
  histogram(edit: EditParams): Histogram {
    const bins = () => new Uint32Array(256), H: Histogram = { r: bins(), g: bins(), b: bins(), l: bins(), clipLow: false, clipHigh: false }
    if (!this.ready) return H
    // grain and dither only smear the counts
    const { data: d } = this.offscreen(this.graphs.hist, { ...edit, effects: { ...edit.effects, grain: { ...edit.effects.grain, amount: 0 } } }, 480), enough = d.length / 4 * 0.0004
    let lo = 0, hi = 0
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2]
      H.r[r]++; H.g[g]++; H.b[b]++; H.l[Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)]++
      if (Math.min(r, g, b) <= 3) lo++ /* same limits as the clipping overlay */
      if (Math.max(r, g, b) >= 252) hi++
    }
    H.clipLow = lo > enough; H.clipHigh = hi > enough
    return H
  }
  /** displayed colour under a canvas point. null outside the photo */
  pick(edit: EditParams, v: ViewState, x: number, y: number, o: RenderOptions = {}): Picked | null {
    if (!this.ready) return null
    const geo = this.geometry(edit, o.ignoreCrop), [ix, iy] = viewOrigin(geo, v), px = Math.floor(x) - ix, py = Math.floor(y) - iy
    if (px < -0.5 || py < -0.5 || px > geo.outW * v.zoom || py > geo.outH * v.zoom) return null
    const n = 48, c = 24, g = this.graphs.pick
    this.run(g, o.before ? this.beforeOf(edit) : edit, geo, { w: n, h: n, ox: 0, oy: 0, s: v.zoom, x0: px - c, y0: py - c }, [n, n], !o.before)
    const t = this.gpu.tex(n, n, 'rgba8', { linear: false })
    g.finish({ out: t, space: 'srgb', levels: 0 })
    const a = this.gpu.read(g.geoTex, [c - 2, c - 2, 5, 5], new Float32Array(25 * 4)), b = this.gpu.read(t, [c, c, 1, 1], new Uint8Array(4))
    this.gpu.free(t)
    if (a[12 * 4 + 3] <= 0) return null
    const s = [0, 0, 0]
    let m = 0
    for (let i = 0; i < 25; i++) if (a[i * 4 + 3] > 0) { m++; for (let k = 0; k < 3; k++) s[k] += a[i * 4 + k] }
    // report colour before lens shading correction: that is what mask samples are compared with
    const p = this.canvasToSource(edit, v, x, y, o), r = p ? Math.hypot((p[0] - 0.5) * geo.W, (p[1] - 0.5) * geo.H) / geo.hd : 0
    const vg = geo.table[Math.min(TAB_W - 1, Math.round(r / LENS_R * (TAB_W - 1))) * 4 + 3]
    return { linear: s.map((q) => q / m / vg) as [number, number, number], rgb: [b[0], b[1], b[2]] }
  }

  // ---------------------------------------------------------------- export
  /** full export: tiled render of the current source at target size, output sharpening + colour space + transfer applied. Async, yields between tiles. */
  async renderExport(edit: EditParams, s: ExportSettings, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<{ width: number; height: number; bits: 8 | 16; data: Uint8Array | Uint16Array }> {
    if (!this.src || !this.info) throw new Error('No photo loaded')
    const { info, gpu } = this, geo = this.geometry(edit), full = geo.size(), { width, height } = exportSize(full.width, full.height, s.resize), scale = Math.max(width / geo.outW, height / geo.outH)
    const bits = s.bits === 16 ? 16 : 8, levels = bits === 8 ? 255 : 0, sharp = s.sharpen !== 'none' ? { screen: [0.55, 0.62], 'print-matte': [1.25, 1.0], 'print-glossy': [0.95, 0.85] }[s.sharpen] : null
    const pad = reach(edit, info, scale) + (sharp ? 2 : 0), size = Math.min(TILE, gpu.maxTexture), core = Math.max(256, size - 2 * pad), nx = Math.ceil(width / core), ny = Math.ceil(height / core)
    const data = new (bits === 16 ? Uint16Array : Uint8Array)(width * height * 3), alloc: [number, number] = [Math.min(size, width), Math.min(size, height)], graph = new Graph(gpu)
    /** pixels read after the context went away are black, so this is asked before a tile is drawn and again once it has been read */
    const check = () => {
      if (this.lost || this.gpu !== gpu || this.gl.isContextLost()) throw new Error('The graphics driver reset during export')
      if (this.dead || this.info !== info) throw new Error('The photo changed during export')
    }
    let out: Tex | null = null, mid: Tex | null = null
    try {
      check()
      out = gpu.tex(...alloc, bits === 16 ? 'rgba32f' : 'rgba8', { linear: false }); mid = sharp && gpu.tex(...alloc, 'rgba16f', { linear: false })
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        signal?.throwIfAborted(); check()
        const cx = i * core, cy = j * core, cw = Math.min(core, width - cx), ch = Math.min(core, height - cy)
        const x0 = Math.max(0, cx - pad), y0 = Math.max(0, cy - pad), w = Math.min(width, cx + cw + pad) - x0, h = Math.min(height, cy + ch + pad) - y0
        this.run(graph, edit, geo, { w, h, ox: 0, oy: 0, s: scale, x0, y0 }, alloc)
        graph.finish({ out: mid ?? out, space: s.colorSpace, levels: mid ? 0 : levels })
        if (mid && sharp) gpu.pass('OUT_SHARP', out, [0, 0, w, h], { uTex: mid }, { uReg: [w, h], uAmt: sharp[0] * { low: 0.55, standard: 1, high: 1.6 }[s.sharpenAmount], uSig: sharp[1], uOutLuma: outLuma(s.colorSpace), uLevels: levels, uPos: [x0, y0] })
        const px = gpu.read(out, [cx - x0, cy - y0, cw, ch], new (bits === 16 ? Float32Array : Uint8Array)(cw * ch * 4)), [k, half] = bits === 16 ? [65535, 0.5] : [1, 0]
        check()
        for (let y = 0, q = 0; y < ch; y++) for (let x = 0, p = ((cy + y) * width + cx) * 3; x < cw; x++, q += 4) { data[p++] = px[q] * k + half; data[p++] = px[q + 1] * k + half; data[p++] = px[q + 2] * k + half }
        onProgress?.((j * nx + i + 1) / (nx * ny))
        await nextTask()
      }
      return { width, height, bits, data }
    } finally { if (!this.lost && this.gpu === gpu) { graph.release(); gpu.free(out); gpu.free(mid) } }
  }

  dispose(): void {
    if (this.dead) return
    this.dead = true
    this.canvas.removeEventListener('webglcontextlost', this.onLost); this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    if (!this.lost) {
      this.upload?.return(undefined as never)
      for (const g of Object.values(this.graphs)) g.release()
      this.src?.dispose(); this.masks?.dispose(); this.gpu.free(this.grain)
      for (const l of this.looks.values()) this.gpu.free(l.lut)
      this.gpu.dispose()
    }
    this.upload = this.src = this.masks = this.keep = null; this.aiData.clear()
  }
}
