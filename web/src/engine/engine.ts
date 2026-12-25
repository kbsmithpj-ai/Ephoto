/** The Engine: owns the WebGL2 context, the photo, and a few render graphs (editor, before, thumbnails, histogram, picker). */
import type { EditParams } from '../types/edits'
import { defaultEdit } from '../types/edits'
import type { AiMask, ExportSettings, HealPatch, PhotoInfo, PixelSource } from '../types/models'
import { Gpu } from './gl'
import type { Tex } from './gl'
import type { Frame } from './geometry'
import { Geometry, LENS_N, LENS_R, viewFrame, viewOrigin } from './geometry'
import type { FinalOptions, LookRef } from './graph'
import { Graph, outLuma, reach } from './graph'
import { MaskStore } from './masks'
import type { OutSpace } from './math'
import { clamp, filmic, flatInverseTable, num } from './math'
import * as S from './shaders'
import { Source } from './source'
import type { Engine, Histogram, LookLut, RenderOptions, ViewState } from './types'
import { LOOK_LOG } from './types'

/** Engine plus extras used by services/ */
export interface EngineX extends Engine {
  /** Upload a source a few milliseconds at a time: call the returned function once per frame until it returns true. Swaps in at the end. */
  beginSource(src: PixelSource): () => boolean
  /** drop heal, thumbnail and tile textures that can be rebuilt */
  trim(): void
  readonly gpuBytes: number; readonly gpuPeak: number
  /** stages the last render() actually redrew (empty = overlays only) and the number of draw passes */
  readonly lastRun: { stages: string[]; passes: number }
}

const TILE = 2048
const nextTask = (): Promise<void> => new Promise((r) => { if (typeof MessageChannel === 'undefined') { setTimeout(r); return } const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r() }; c.port2.postMessage(0) })
const abortError = () => (typeof DOMException !== 'undefined' ? new DOMException('Cancelled', 'AbortError') : Object.assign(new Error('Cancelled'), { name: 'AbortError' }))

/** seeded film grain: rg = fine and clumped luminance noise, ba = colour noise; unit variance, tileable */
function grainPixels(n: number): Float32Array {
  let s = 0x9e3779b9
  const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296 }
  const white = () => { const a = new Float32Array(n * n); for (let i = 0; i < a.length; i += 2) { const r = Math.sqrt(-2 * Math.log(rnd() + 1e-9)), t = 6.2831853 * rnd(); a[i] = r * Math.cos(t); a[i + 1] = r * Math.sin(t) } return a }
  const blur = (a: Float32Array, sigma: number) => {
    const R = Math.ceil(sigma * 3), k = Array.from({ length: R + 1 }, (_, i) => Math.exp(-0.5 * (i / sigma) ** 2)); let src = a
    for (const [dx, dy] of [[1, 0], [0, 1]]) { const o = new Float32Array(n * n); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { let v = 0; for (let i = -R; i <= R; i++) v += k[Math.abs(i)] * src[((y + dy * i + n) % n) * n + ((x + dx * i + n) % n)]; o[y * n + x] = v } src = o }
    return src
  }
  const unit = (a: Float32Array) => { let m = 0, v = 0; for (const x of a) m += x; m /= a.length; for (const x of a) v += (x - m) ** 2; v = 1 / Math.sqrt(v / a.length); return a.map((x) => (x - m) * v) }
  const f1 = unit(blur(white(), 0.62)), f2 = unit(blur(white(), 1.25)), f3 = unit(blur(white(), 2.6)), c1 = unit(blur(white(), 1.1)), c2 = unit(blur(white(), 1.1))
  const o = new Float32Array(n * n * 4)
  for (let i = 0; i < n * n; i++) { o[i * 4] = Math.fround(0.9 * f1[i] + 0.44 * f2[i]); o[i * 4 + 1] = 0.55 * f1[i] + 0.68 * f2[i] + 0.48 * f3[i]; o[i * 4 + 2] = c1[i]; o[i * 4 + 3] = c2[i] }
  return o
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

class EngineImpl implements EngineX {
  private gl: WebGL2RenderingContext
  private gpu!: Gpu
  private info: PhotoInfo | null = null
  private src: Source | null = null
  /** last non-full pixels, kept on the CPU so a lost GPU context can repaint at once */
  private keep: PixelSource | null = null
  private masks: MaskStore | null = null
  private aiData = new Map<string, AiMask>()
  private patches: { list: HealPatch[]; level: PixelSource['level'] } | null = null
  private graphs: Record<'main' | 'before' | 'aux' | 'hist' | 'pick', Graph> = {} as never
  private resolver: (id: string) => LookLut | null = () => null
  private looks = new Map<string, { ref: LookRef; lut: LookLut; used: number }>()
  private lookRev = 1; private tick = 0
  private grain!: Tex
  private space: OutSpace = 'srgb'
  private inverse = flatInverseTable(1024)
  private lost = false; private dead = false
  private geoCache: Geometry[] = []
  lastRun = { stages: [] as string[], passes: 0 }

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = (canvas as HTMLCanvasElement).getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' }) as WebGL2RenderingContext | null
    if (!gl) throw new Error('This browser or graphics driver has no WebGL2, which Ephoto needs')
    this.gl = gl
    canvas.addEventListener('webglcontextlost', this.onLost as EventListener)
    canvas.addEventListener('webglcontextrestored', this.onRestored as EventListener)
    this.init()
  }
  private init(): void {
    this.gpu = new Gpu(this.gl)
    const wide = typeof matchMedia === 'function' && matchMedia('(color-gamut: p3)').matches
    this.space = 'srgb'
    if (wide && 'drawingBufferColorSpace' in this.gl) { try { this.gl.drawingBufferColorSpace = 'display-p3'; if (this.gl.drawingBufferColorSpace === 'display-p3') this.space = 'display-p3' } catch { /* stay in sRGB */ } }
    for (const k of ['main', 'before', 'aux', 'hist', 'pick'] as const) this.graphs[k] = new Graph(this.gpu)
    const n = 512
    this.grain = this.gpu.tex(n, n, 'rgba16f', { levels: 10, repeat: true })
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.grain.tex)
    this.gl.texSubImage2D(this.gl.TEXTURE_2D, 0, 0, 0, n, n, this.gl.RGBA, this.gl.FLOAT, grainPixels(n))
    this.gl.generateMipmap(this.gl.TEXTURE_2D)
    // start compiling the big shaders right away
    const g = this.gpu
    g.prog('geo', S.GEO); g.prog('main', S.MAIN); g.prog('final', S.FINAL); g.prog('fineH', S.FINE_H); g.prog('fineV', S.FINE_V)
    g.prog('nrCpack', S.NR_CPACK); g.prog('nrChroma', S.NR_CHROMA); g.prog('nrCombine', S.NR_COMBINE)
  }
  private onLost = (e: Event): void => { e.preventDefault(); this.lost = true }
  private onRestored = (): void => {
    if (this.dead) return
    this.lost = false; this.looks.clear(); this.masks = null; this.src = null; this.init()
    if (this.info) {
      this.masks = new MaskStore(this.gpu, this.info.width, this.info.height)
      for (const [k, m] of this.aiData) this.masks.setAi(k, m)
      if (this.keep) this.setSource(this.keep)
    }
  }
  get maxTexture(): number { return this.gpu.maxTexture }
  get gpuBytes(): number { return this.gpu.bytes }
  get gpuPeak(): number { return this.gpu.peak }

  // ---------------------------------------------------------------- photo
  setPhoto(info: PhotoInfo, src: PixelSource): void {
    this.info = info; this.keep = null; this.patches = null; this.aiData.clear(); this.geoCache = []
    if (this.lost) { if (src.level !== 'full') this.keep = src; return }
    this.src?.dispose(); this.src = null; this.masks?.dispose()
    for (const g of [this.graphs.before, this.graphs.aux, this.graphs.pick, this.graphs.hist]) g.release()
    this.masks = new MaskStore(this.gpu, info.width, info.height)
    this.setSource(src)
  }
  private flat(): boolean { return !this.info?.camToWork }
  setSource(src: PixelSource): void { const step = this.beginSource(src); while (!step()); }
  beginSource(src: PixelSource): () => boolean {
    const info = this.info
    if (!info || this.dead) return () => true
    if (src.level !== 'full') this.keep = src
    if (this.lost) return () => true
    const gpu = this.gpu, it = Source.create(gpu, src, info.width, info.height, this.flat(), this.inverse)
    let done = false
    return () => {
      if (done) return true
      if (this.lost || this.dead || this.gpu !== gpu) return (done = true)
      if (this.info !== info) { it.return(undefined as never); return (done = true) }
      const r = it.next()
      if (!r.done) return false
      this.src?.dispose(); this.src = r.value
      if (this.patches) this.src.setPatches(this.patches.list, this.patches.level)
      return (done = true)
    }
  }
  hasLevel(): PixelSource['level'] | null { return this.src?.level ?? null }
  setPatches(list: HealPatch[], level: PixelSource['level']): void { this.patches = { list, level }; if (!this.lost) this.src?.setPatches(list, level) }
  setAiMask(key: string, m: AiMask): void { this.aiData.set(key, m); if (!this.lost) this.masks?.setAi(key, m) }
  hasAiMask(key: string): boolean { return this.aiData.has(key) }
  setLookResolver(fn: (id: string) => LookLut | null): void { this.resolver = fn }

  // ---------------------------------------------------------------- looks
  private fallback: LookLut | null = null
  private defaultLut(): LookLut {
    if (this.fallback) return this.fallback
    const n = 33, data = new Float32Array(n * n * n * 3), v = Array.from({ length: n }, (_, i) => filmic(LOOK_LOG.minEv + i / (n - 1) * (LOOK_LOG.maxEv - LOOK_LOG.minEv)))
    let o = 0
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) { data[o++] = v[r]; data[o++] = v[g]; data[o++] = v[b] }
    return (this.fallback = { size: n, data, mono: false })
  }
  private lookRef(id: string, lut: LookLut): LookRef {
    let e = this.looks.get(id)
    if (!e || e.lut !== lut) {
      const g = this.gl
      if (e) g.deleteTexture(e.ref.tex)
      if (this.looks.size >= 8 && !e) { const old = [...this.looks.entries()].sort((a, b) => a[1].used - b[1].used)[0]; g.deleteTexture(old[1].ref.tex); this.looks.delete(old[0]) }
      const n = lut.size, px = new Float32Array(n * n * n * 4), tex = g.createTexture()!
      for (let i = 0, j = 0; i < px.length; i += 4) { px[i] = lut.data[j++]; px[i + 1] = lut.data[j++]; px[i + 2] = lut.data[j++]; px[i + 3] = 1 }
      g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_3D, tex); g.texStorage3D(g.TEXTURE_3D, 1, g.RGBA16F, n, n, n); g.texSubImage3D(g.TEXTURE_3D, 0, 0, 0, 0, n, n, n, g.RGBA, g.FLOAT, px)
      for (const p of [g.TEXTURE_MIN_FILTER, g.TEXTURE_MAG_FILTER]) g.texParameteri(g.TEXTURE_3D, p, g.NEAREST)
      e = { lut, used: 0, ref: { id, tex, size: n, flat: false, rev: this.lookRev++ } }
      this.looks.set(id, e)
    }
    e.used = ++this.tick
    return e.ref
  }
  private resolve(edit: EditParams): { look: LookRef; standard: LookRef } {
    // files that are already rendered get an exact round trip as their "standard"
    const flat = this.flat(), FLAT: LookRef = { id: 'standard', tex: null, size: 2, flat: true, rev: 0 }
    const get = (id: string) => { try { return this.resolver(id) } catch { return null } }
    const standard = flat ? FLAT : this.lookRef('standard', get('standard') ?? this.defaultLut())
    let id = String(edit.look?.id ?? 'auto')
    if (id === 'auto') id = flat ? 'standard' : this.info!.filmSimulation || 'standard'
    if (id === 'standard') return { look: standard, standard }
    const lut = get(id)
    return { look: lut ? this.lookRef(id, lut) : standard, standard }
  }

  // ---------------------------------------------------------------- geometry
  private geometry(edit: EditParams, ignoreCrop = false): Geometry {
    const i = this.info!, g = new Geometry(i.width, i.height, edit, i.lens, ignoreCrop), hit = this.geoCache.find((x) => x.key === g.key)
    if (hit) return hit
    this.geoCache.unshift(g); this.geoCache.length = Math.min(this.geoCache.length, 6)
    return g
  }
  outputSize(edit: EditParams, o?: Pick<RenderOptions, 'ignoreCrop'>): { width: number; height: number } { return this.info ? this.geometry(edit, o?.ignoreCrop).size() : { width: 0, height: 0 } }
  canvasToSource(edit: EditParams, v: ViewState, x: number, y: number, o?: Pick<RenderOptions, 'ignoreCrop'>): [number, number] | null {
    if (!this.info) return null
    const g = this.geometry(edit, o?.ignoreCrop), [ix, iy] = viewOrigin(g, v)
    return g.outToSource((x - ix) / v.zoom, (y - iy) / v.zoom)
  }
  sourceToCanvas(edit: EditParams, v: ViewState, x: number, y: number, o?: Pick<RenderOptions, 'ignoreCrop'>): [number, number] | null {
    if (!this.info) return null
    const g = this.geometry(edit, o?.ignoreCrop), p = g.sourceToOut(x, y), [ix, iy] = viewOrigin(g, v)
    return p && [p[0] * v.zoom + ix, p[1] * v.zoom + iy]
  }

  // ---------------------------------------------------------------- rendering
  private beforeOf(e: EditParams): EditParams { return { ...defaultEdit(), lens: e.lens, transform: e.transform, orient: e.orient, crop: e.crop } }
  private run(g: Graph, edit: EditParams, geo: Geometry, frame: Frame, alloc: [number, number], heals = true): void {
    this.src!.heal(heals)
    g.run({ info: this.info!, src: this.src!, masks: this.masks!, geo, frame, edit, ...this.resolve(edit), grain: this.grain, alloc })
  }
  render(edit: EditParams, v: ViewState, o: RenderOptions = {}): void {
    if (this.lost || this.dead) return
    const g = this.gl, W = Math.max(1, Math.round(v.width)), H = Math.max(1, Math.round(v.height)), n0 = this.gpu.passes
    if (this.canvas.width !== W) this.canvas.width = W
    if (this.canvas.height !== H) this.canvas.height = H
    this.lastRun = { stages: [], passes: 0 }
    const clear = () => { g.bindFramebuffer(g.FRAMEBUFFER, null); g.disable(g.SCISSOR_TEST); g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT) }
    if (!this.info || !this.src || !(v.zoom > 0)) return clear()
    const geo = this.geometry(edit, o.ignoreCrop), view = { ...v, width: W, height: H }, frame = viewFrame(geo, view)
    if (!frame) return clear()
    const split = o.before ? null : typeof o.split === 'number' ? clamp(o.split, 0, 1) : null, alloc: [number, number] = [W, H], base = { canvasH: H, out: null, space: this.space, levels: 255 }
    const main = this.graphs.main, before = this.graphs.before, stages: string[] = []
    if (o.before || (split !== null && split > 0)) {
      const b = this.beforeOf(edit)
      this.run(before, b, geo, frame, alloc, false); stages.push(...before.ran.map((s) => 'before:' + s))
    } else before.release()
    if (!o.before && (split === null || split < 1)) { main.wantFine = o.debug === 'sharpenMask'; this.run(main, edit, geo, frame, alloc); stages.push(...main.ran) }
    clear()
    const x = split === null ? 0 : Math.round(split * W)
    if (o.before) before.finish({ ...base, clip: o.clipping })
    else {
      if (split !== null && x > 0) before.finish({ ...base, scissor: [0, 0, x, H] })
      const ov = o.maskOverlay
      if (x < W) main.finish({ ...base, clip: o.clipping, spot: o.spotView?.threshold ?? null, sharpenMask: o.debug === 'sharpenMask', overlay: ov ? { maskId: ov.maskId, color: ov.color ?? [1, 0.13, 0.13], opacity: ov.opacity ?? 0.5, solo: !!ov.solo } : null, scissor: split !== null ? [x, 0, W - x, H] : undefined })
    }
    this.lastRun = { stages, passes: this.gpu.passes - n0 }
  }

  private offscreen(g: Graph, edit: EditParams, long: number): { w: number; h: number; t: Tex } {
    const geo = this.geometry(edit), k = Math.max(1, Math.round(long)) / Math.max(geo.outW, geo.outH), w = Math.max(1, Math.round(geo.outW * k)), h = Math.max(1, Math.round(geo.outH * k))
    this.run(g, edit, geo, { w, h, ox: 0, oy: 0, s: k, x0: 0, y0: 0 }, [w, h])
    const t = this.gpu.tex(w, h, 'rgba8', { linear: false })
    g.finish({ out: t, space: 'srgb', levels: 255 })
    return { w, h, t }
  }
  renderToRGBA(edit: EditParams, longEdge: number): { width: number; height: number; data: Uint8ClampedArray } {
    if (!this.src || this.lost || this.dead) return { width: 1, height: 1, data: new Uint8ClampedArray(4) }
    const { w, h, t } = this.offscreen(this.graphs.aux, edit, Math.min(longEdge, this.maxTexture)), data = new Uint8ClampedArray(w * h * 4)
    this.gpu.target([t]); this.gl.readPixels(0, 0, w, h, this.gl.RGBA, this.gl.UNSIGNED_BYTE, new Uint8Array(data.buffer)); this.gpu.free(t)
    return { width: w, height: h, data }
  }
  histogram(edit: EditParams): Histogram {
    const H: Histogram = { r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256), l: new Uint32Array(256), clipLow: false, clipHigh: false }
    if (!this.src || this.lost || this.dead) return H
    // grain and dither only smear the counts
    const e = edit.effects.grain.amount ? { ...edit, effects: { ...edit.effects, grain: { ...edit.effects.grain, amount: 0 } } } : edit
    const { w, h, t } = this.offscreen(this.graphs.hist, e, 480), d = new Uint8Array(w * h * 4)
    this.gpu.target([t]); this.gl.readPixels(0, 0, w, h, this.gl.RGBA, this.gl.UNSIGNED_BYTE, d); this.gpu.free(t)
    let lo = 0, hi = 0
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2]
      H.r[r]++; H.g[g]++; H.b[b]++; H.l[Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)]++
      if (Math.min(r, g, b) <= 3) lo++ /* same limits as the clipping overlay */
      if (Math.max(r, g, b) >= 252) hi++
    }
    H.clipLow = lo > w * h * 0.0004; H.clipHigh = hi > w * h * 0.0004
    return H
  }
  pick(edit: EditParams, v: ViewState, x: number, y: number, o: RenderOptions = {}): { linear: [number, number, number]; rgb: [number, number, number] } | null {
    if (!this.src || this.lost || this.dead) return null
    const geo = this.geometry(edit, o.ignoreCrop), [ix, iy] = viewOrigin(geo, v), px = Math.floor(x) - ix, py = Math.floor(y) - iy
    if (px < -0.5 || py < -0.5 || px > geo.outW * v.zoom || py > geo.outH * v.zoom) return null
    const n = 48, c = 24, g = this.graphs.pick, gl = this.gl
    this.run(g, o.before ? this.beforeOf(edit) : edit, geo, { w: n, h: n, ox: 0, oy: 0, s: v.zoom, x0: px - c, y0: py - c }, [n, n], !o.before)
    const t = this.gpu.tex(n, n, 'rgba8', { linear: false }), a = new Float32Array(25 * 4), b = new Uint8Array(4)
    g.finish({ out: t, space: 'srgb', levels: 0 })
    this.gpu.target([g.geoTex]); gl.readPixels(c - 2, c - 2, 5, 5, gl.RGBA, gl.FLOAT, a)
    this.gpu.target([t]); gl.readPixels(c, c, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, b); this.gpu.free(t)
    if (a[12 * 4 + 3] <= 0) return null
    const s = [0, 0, 0]
    let m = 0
    for (let i = 0; i < 25; i++) if (a[i * 4 + 3] > 0) { m++; for (let k = 0; k < 3; k++) s[k] += a[i * 4 + k] }
    // report colour before lens shading correction: that is what mask samples are compared with
    const p = this.canvasToSource(edit, v, x, y, o), r = p ? Math.hypot((p[0] - 0.5) * geo.W, (p[1] - 0.5) * geo.H) / geo.hd : 0
    const vg = geo.table[Math.min(LENS_N - 1, Math.round(r / LENS_R * (LENS_N - 1))) * 4 + 3]
    return { linear: s.map((q) => q / m / vg) as [number, number, number], rgb: [b[0], b[1], b[2]] }
  }

  // ---------------------------------------------------------------- export
  async renderExport(edit: EditParams, s: ExportSettings, onProgress?: (f: number) => void, signal?: AbortSignal): Promise<{ width: number; height: number; bits: 8 | 16; data: Uint8Array | Uint16Array }> {
    if (!this.src || !this.info) throw new Error('No photo loaded')
    const info = this.info, geo = this.geometry(edit), full = geo.size(), { width, height } = exportSize(full.width, full.height, s.resize), scale = Math.max(width / geo.outW, height / geo.outH)
    const bits = s.bits === 16 ? 16 : 8, sharp = s.sharpen !== 'none' ? { screen: [0.55, 0.62], 'print-matte': [1.25, 1.0], 'print-glossy': [0.95, 0.85] }[s.sharpen] : null, amt = sharp ? sharp[0] * { low: 0.55, standard: 1, high: 1.6 }[s.sharpenAmount] : 0
    const pad = reach(edit, info, scale) + (sharp ? 2 : 0), size = Math.min(TILE, this.maxTexture), core = Math.max(256, size - 2 * pad), nx = Math.ceil(width / core), ny = Math.ceil(height / core)
    const data = bits === 16 ? new Uint16Array(width * height * 3) : new Uint8Array(width * height * 3), alloc: [number, number] = [Math.min(size, width), Math.min(size, height)]
    const space: OutSpace = s.colorSpace, gpu = this.gpu, gl = this.gl, graph = new Graph(gpu)
    let out: Tex | null = null, mid: Tex | null = null
    try {
      out = gpu.tex(alloc[0], alloc[1], bits === 16 ? 'rgba32f' : 'rgba8', { linear: false }); mid = sharp ? gpu.tex(alloc[0], alloc[1], 'rgba16f', { linear: false }) : null
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        if (signal?.aborted) throw abortError()
        if (this.lost || this.dead || this.info !== info) throw new Error(this.lost ? 'The graphics driver reset during export' : 'The photo changed during export')
        const cx = i * core, cy = j * core, cw = Math.min(core, width - cx), ch = Math.min(core, height - cy)
        const x0 = Math.max(0, cx - pad), y0 = Math.max(0, cy - pad), x1 = Math.min(width, cx + cw + pad), y1 = Math.min(height, cy + ch + pad), w = x1 - x0, h = y1 - y0
        this.run(graph, edit, geo, { w, h, ox: 0, oy: 0, s: scale, x0, y0 }, alloc)
        const levels = bits === 8 ? 255 : 0, f: FinalOptions = { out: mid ?? out, space, levels: mid ? 0 : levels }
        graph.finish(f)
        if (mid) gpu.pass(gpu.prog('outSharp', S.OUT_SHARP), out, [0, 0, w, h], { uTex: mid }, { uReg: [w, h], uAmt: amt, uSig: sharp![1], uOutLuma: outLuma(space), uLevels: levels, uPos: [x0, y0] })
        gpu.target([out])
        if (bits === 8) {
          const b = new Uint8Array(cw * ch * 4)
          gl.readPixels(cx - x0, cy - y0, cw, ch, gl.RGBA, gl.UNSIGNED_BYTE, b)
          for (let y = 0, q = 0; y < ch; y++) for (let x = 0, p = ((cy + y) * width + cx) * 3; x < cw; x++, q += 4) { data[p++] = b[q]; data[p++] = b[q + 1]; data[p++] = b[q + 2] }
        } else {
          const b = new Float32Array(cw * ch * 4)
          gl.readPixels(cx - x0, cy - y0, cw, ch, gl.RGBA, gl.FLOAT, b)
          for (let y = 0, q = 0; y < ch; y++) for (let x = 0, p = ((cy + y) * width + cx) * 3; x < cw; x++, q += 4) { data[p++] = b[q] * 65535 + 0.5; data[p++] = b[q + 1] * 65535 + 0.5; data[p++] = b[q + 2] * 65535 + 0.5 }
        }
        onProgress?.((j * nx + i + 1) / (nx * ny))
        await nextTask()
      }
      return { width, height, bits, data }
    } finally { if (!this.lost && this.gpu === gpu) { graph.release(); gpu.free(out); gpu.free(mid) } }
  }

  trim(): void { if (!this.lost) for (const k of ['before', 'aux', 'pick'] as const) this.graphs[k].release() }
  dispose(): void {
    if (this.dead) return
    this.dead = true
    this.canvas.removeEventListener('webglcontextlost', this.onLost as EventListener); this.canvas.removeEventListener('webglcontextrestored', this.onRestored as EventListener)
    if (!this.lost) {
      for (const g of Object.values(this.graphs)) g.release()
      this.src?.dispose(); this.masks?.dispose(); this.gpu.free(this.grain)
      for (const l of this.looks.values()) this.gl.deleteTexture(l.ref.tex)
      this.gpu.dispose()
    }
    this.src = null; this.masks = null; this.keep = null; this.aiData.clear()
  }
}

export function createEngine(canvas: HTMLCanvasElement | OffscreenCanvas): EngineX { return new EngineImpl(canvas) }
