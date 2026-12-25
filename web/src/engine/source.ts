/** Photo pixels on the GPU: mipmapped source with heal patches baked in, plus low-res guides shared by every view. */
import type { HealPatch, PixelLevel, PixelSource } from '../types/models'
import type { Box, Gpu, ProgramName, Tex, Uniforms } from './gl'
import { halfTable, luma, srgbEncode, toHalf } from './math'

const STRIP = 256
const LEVEL_LONG: Record<PixelLevel, number> = { small: 1024, preview: 2560, full: Infinity }

/** box-average k x k in half floats: only for drivers whose largest texture is smaller than the photo */
function shrink(src: PixelSource, k: number): PixelSource {
  const w = Math.floor(src.width / k), h = Math.floor(src.height / k), out = new Uint16Array(w * h * 3), t = halfTable(), d = src.data, W = src.width * 3
  for (let y = 0, o = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    let s = 0
    for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) s += t[d[(y * k + j) * W + (x * k + i) * 3 + c]]
    out[o++] = toHalf(s / (k * k))
  }
  return { level: src.level, width: w, height: h, data: out }
}

/** colour of the brightest haze: average of the pixels whose darkest channel is highest */
export function estimateAir(src: PixelSource, flat: boolean, inverse: ArrayLike<number>): [number, number, number] {
  const t = halfTable(), n = 160, cell: { k: number; c: [number, number, number] }[] = [], sx = src.width / n, sy = src.height / n
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const c: [number, number, number] = [0, 0, 0]
    for (let q = 0; q < 4; q++) {
      const o = (Math.min(src.height - 1, Math.floor((y + 0.25 + 0.5 * (q >> 1)) * sy)) * src.width + Math.min(src.width - 1, Math.floor((x + 0.25 + 0.5 * (q & 1)) * sx))) * 3
      for (let i = 0; i < 3; i++) { let v = Math.max(0, t[src.data[o + i]]); if (flat) v = 0.18 * 2 ** inverse[Math.round(srgbEncode(Math.min(1, v)) * (inverse.length - 1))]; c[i] += Math.min(v, 3) / 4 }
    }
    cell.push({ k: Math.min(c[0], c[1], c[2]), c })
  }
  cell.sort((a, b) => b.k - a.k)
  const m = Math.max(1, Math.round(cell.length * 0.01)), a: [number, number, number] = [0, 0, 0]
  for (let i = 0; i < m; i++) for (let j = 0; j < 3; j++) a[j] += cell[i].c[j] / m
  // a little of the way to neutral, and never so dark that normalising blows up
  const y = Math.max(luma(a), 0.02)
  return a.map((v) => Math.max(0.3 * y, v * 0.75 + y * 0.25)) as [number, number, number]
}

interface Rect { x: number; y: number; w: number; h: number }

export class Source {
  readonly tex: Tex
  /** size of every mip level */
  readonly levels: { w: number; h: number }[] = []
  /** changes whenever pixel values change */
  rev = 0
  readonly level: PixelLevel
  readonly w: number; readonly h: number
  readonly air: [number, number, number]
  /** low-res maps made from the current pixels; dropped when those change */
  private guide: { L: Tex; M: Tex } | null = null; private haze: Tex | null = null
  private patches: HealPatch[] = []; private patchLevel: PixelLevel = 'preview'
  /** untouched pixels under the patches: heals can be lifted off again */
  private backup: (Rect & { t: Tex })[] = []
  private applied = false
  private static counter = 1

  private constructor(private gpu: Gpu, src: PixelSource, readonly fullW: number, readonly fullH: number, readonly flat: boolean, inverse: ArrayLike<number>, /** integer factor lost to a small max texture */ private shrunk: number) {
    this.level = src.level; this.w = src.width; this.h = src.height
    this.air = estimateAir(src, flat, inverse)
    let w = src.width, h = src.height
    this.levels.push({ w, h })
    while (Math.max(w, h) > 8) { w = Math.max(1, w >> 1); h = Math.max(1, h >> 1); this.levels.push({ w, h }) }
    this.tex = gpu.tex(src.width, src.height, 'rgba16f', { levels: this.levels.length })
    this.touch()
  }
  private touch(): void { this.rev = Source.counter++; this.gpu.free(this.guide?.L); this.gpu.free(this.guide?.M); this.gpu.free(this.haze); this.guide = this.haze = null }

  /** Uploads in strips. Iterate to completion (each step a few ms on a GPU) and take the return value. */
  static *create(gpu: Gpu, input: PixelSource, fullW: number, fullH: number, flat: boolean, inverse: ArrayLike<number>): Generator<void, Source> {
    const k = Math.ceil(Math.max(input.width, input.height) / gpu.maxTexture), src = k > 1 ? shrink(input, k) : input
    const s = new Source(gpu, src, fullW, fullH, flat, inverse, k), strip = gpu.tex(src.width, Math.min(STRIP, src.height), 'rgb16f', { linear: false })
    let complete = false
    try {
      for (let y = 0; y < src.height; y += STRIP) {
        const h = Math.min(STRIP, src.height - y)
        gpu.sub(strip, 'rgb16f', 0, h, src.data.subarray(y * src.width * 3, (y + h) * src.width * 3))
        gpu.pass('COPY_RGB', s.tex, [0, y, src.width, h], { uSrc: strip }, { uOff: [0, y] })
        if (y + STRIP < src.height) yield
      }
      s.mips()
      complete = true
      return s
    } finally { /* also reached when the caller gives up half-way through */ gpu.free(strip); if (!complete) s.dispose() }
  }

  /** rebuild the mip chain, only inside the given source rectangles when there are few */
  private mips(rects?: Rect[]): void {
    const g = this.gpu.gl, list = rects && rects.length <= 40 ? rects : [{ x: 0, y: 0, w: this.w, h: this.h }]
    for (let l = 1; l < this.levels.length; l++) {
      const a = this.levels[l - 1], b = this.levels[l]
      this.gpu.bind(this.tex)
      // reading exactly one level while writing another is well-defined
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_BASE_LEVEL, l - 1); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAX_LEVEL, l - 1)
      const kx = b.w / this.w, ky = b.h / this.h
      for (const r of list) {
        const x0 = Math.max(0, Math.floor(r.x * kx) - 1), y0 = Math.max(0, Math.floor(r.y * ky) - 1), x1 = Math.min(b.w, Math.ceil((r.x + r.w) * kx) + 1), y1 = Math.min(b.h, Math.ceil((r.y + r.h) * ky) + 1)
        this.gpu.pass('MIP', this.tex, [x0, y0, x1 - x0, y1 - y0], { uSrc: this.tex }, { uFrom: [a.w, a.h], uTo: [b.w, b.h] }, { level: l })
      }
    }
    this.gpu.bind(this.tex)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_BASE_LEVEL, 0); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAX_LEVEL, this.levels.length - 1)
  }

  setPatches(patches: HealPatch[], level: PixelLevel): void { this.lift(); this.patches = patches; this.patchLevel = level }
  /** make the texture match "with heals" or "without heals" */
  heal(on: boolean): void { if (on && this.patches.length) this.lay(); else this.lift() }

  private lay(): void {
    if (this.applied) return
    this.applied = true
    // patches are measured in pixels of the level they were made for
    const size = Math.min(Math.max(this.fullW, this.fullH), LEVEL_LONG[this.patchLevel]), k = this.patchLevel === this.level ? 1 / this.shrunk : Math.max(this.w, this.h) / size
    for (const p of this.patches) {
      const [px, py, pw, ph] = [p.x, p.y, p.w, p.h].map((v) => v * k), x = Math.max(0, Math.floor(px)), y = Math.max(0, Math.floor(py)), w = Math.min(this.w, Math.ceil(px + pw)) - x, h = Math.min(this.h, Math.ceil(py + ph)) - y
      if (w <= 0 || h <= 0) continue
      const t = this.gpu.tex(w, h, 'rgba16f', { linear: false })
      this.gpu.copy(this.tex, t, 0, 0, [x, y, w, h])
      this.backup.push({ t, x, y, w, h })
      const pt = this.gpu.tex(p.w, p.h, 'rgba16f', { data: p.data })
      this.gpu.pass('PATCH', this.tex, [x, y, w, h], { uPatch: pt }, { uRect: [px, py, pw, ph] }, { blend: ['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA', 'ZERO', 'ONE'] })
      this.gpu.free(pt)
    }
    this.mips(this.backup); this.touch()
  }
  private lift(): void {
    if (!this.applied) return
    this.applied = false
    const list = this.backup.reverse()
    for (const b of list) { this.gpu.copy(b.t, this.tex, b.x, b.y, [0, 0, b.w, b.h]); this.gpu.free(b.t) }
    this.backup = []
    this.mips(list); this.touch()
  }

  private lod(w: number): number { return Math.min(this.levels.length - 1, Math.max(0, Math.log2(this.w / w) - 1)) }
  /** size of the whole photo scaled to this long edge */
  size(long: number): [number, number] { const k = Math.min(1, long / Math.max(this.fullW, this.fullH)); return [Math.max(1, Math.round(this.fullW * k)), Math.max(1, Math.round(this.fullH * k))] }
  /** in place */
  blur(t: Tex, sigma: number): Tex {
    const tmp = this.gpu.tex(t.w, t.h, 'rgba16f'), box: Box = [0, 0, t.w, t.h], u = { uTexel: [1 / t.w, 1 / t.h], uSigma: sigma }
    this.gpu.pass('GAUSS', tmp, box, { uTex: t }, { ...u, uDir: [1, 0] }); this.gpu.pass('GAUSS', t, box, { uTex: tmp }, { ...u, uDir: [0, 1] })
    this.gpu.free(tmp)
    return t
  }
  /** draw the whole photo, reduced to the size of `out`, through one of the low-res programs */
  lowres(name: ProgramName, out: Tex, tab: Tex, u: Uniforms = {}): void {
    this.gpu.pass(name, out, [0, 0, out.w, out.h], { uSrc: this.tex, uTab: tab }, { uTexel: [1 / out.w, 1 / out.h], uLod: this.lod(out.w), uFlat: this.flat, ...u })
  }

  /** edge-aware bases for tone (wide) and clarity (medium): linear models of log luminance */
  guides(tab: Tex): { L: Tex; M: Tex } {
    if (this.guide) return this.guide
    const G = this.gpu, [mw, mh] = this.size(768), [lw, lh] = this.size(320), m = G.tex(mw, mh, 'rgba16f'), l = G.tex(lw, lh, 'rgba16f')
    this.lowres('GUIDE_LUM', m, tab)
    G.pass('BOX_DOWN', l, [0, 0, lw, lh], { uTex: m }, { uTexel: [1 / lw, 1 / lh] })
    const fin = (t: Tex, spread: number, eps: number) => {
      const sigma = Math.max(t.w, t.h) * spread, o = G.tex(t.w, t.h, 'rgba16f')
      G.pass('GUIDE_AB', o, [0, 0, t.w, t.h], { uTex: this.blur(t, sigma) }, { uEps: eps }); G.free(t)
      return this.blur(o, sigma * 0.8)
    }
    return (this.guide = { M: fin(m, 0.0125, 0.16), L: fin(l, 0.028, 0.30) })
  }
  hazeMap(tab: Tex): Tex {
    if (this.haze) return this.haze
    const G = this.gpu, [w, h] = this.size(512), a = G.tex(w, h, 'rgba16f'), b = G.tex(w, h, 'rgba16f'), r = Math.max(2, Math.round(Math.max(w, h) * 0.011)), box: Box = [0, 0, w, h], u = { uR: r, uSize: [w, h] }
    this.lowres('HAZE_MIN', a, tab, { uAir: this.air })
    G.pass('HAZE_ERODE', b, box, { uTex: a }, { ...u, uDir: [1, 0], uLast: false }); G.pass('HAZE_ERODE', a, box, { uTex: b }, { ...u, uDir: [0, 1], uLast: true })
    G.pass('HAZE_AB', b, box, { uTex: this.blur(a, r * 2.2) }, {}); G.free(a)
    return (this.haze = this.blur(b, r * 1.8))
  }
  dispose(): void {
    for (const b of this.backup) this.gpu.free(b.t)
    this.backup = []
    this.touch(); this.gpu.free(this.tex)
  }
}
