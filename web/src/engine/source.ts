/** Photo pixels on the GPU: mipmapped source with heal patches baked in, plus low-res guides shared by every view. */
import type { HealPatch, PixelLevel, PixelSource } from '../types/models'
import type { Gpu, Tex } from './gl'
import { halfTable, luma, srgbEncode, toHalf } from './math'
import * as S from './shaders'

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

interface Level { w: number; h: number }

export class Source {
  tex: Tex; levels: Level[] = []
  /** changes whenever pixel values change */
  rev = 0
  readonly level: PixelLevel
  readonly w: number; readonly h: number
  readonly air: [number, number, number]
  guideL: Tex | null = null; guideM: Tex | null = null; haze: Tex | null = null
  private hazeRev = -1; private guideRev = -1
  private patches: HealPatch[] = []; private patchLevel: PixelLevel = 'preview'
  /** untouched pixels under the patches: heals can be lifted off again */
  private backup: { t: Tex; x: number; y: number; w: number; h: number }[] = []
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
  private touch(): void { this.rev = Source.counter++ }

  /** Uploads in strips. Iterate to completion (each step a few ms on a GPU) and take the return value. */
  static *create(gpu: Gpu, input: PixelSource, fullW: number, fullH: number, flat: boolean, inverse: ArrayLike<number>): Generator<void, Source> {
    const k = Math.ceil(Math.max(input.width, input.height) / gpu.maxTexture), src = k > 1 ? shrink(input, k) : input
    const s = new Source(gpu, src, fullW, fullH, flat, inverse, k), p = gpu.prog('copy', S.COPY_RGB)
    const strip = gpu.tex(src.width, Math.min(STRIP, src.height), 'rgb16f', { linear: false })
    try {
      for (let y = 0; y < src.height; y += STRIP) {
        const h = Math.min(STRIP, src.height - y)
        gpu.sub(strip, 'rgb16f', 0, 0, src.width, h, src.data.subarray(y * src.width * 3, (y + h) * src.width * 3))
        gpu.pass(p, s.tex, [0, y, src.width, h], { uSrc: strip }, { uOff: [0, y] })
        if (y + STRIP < src.height) yield
      }
      s.mips(null)
      return s
    } catch (e) { s.dispose(); throw e } finally { gpu.free(strip) }
  }
  static now(gpu: Gpu, src: PixelSource, w: number, h: number, flat: boolean, inverse: ArrayLike<number>): Source {
    const g = Source.create(gpu, src, w, h, flat, inverse)
    for (;;) { const r = g.next(); if (r.done) return r.value }
  }

  /** rebuild the mip chain, only inside the given source rectangles when there are few */
  private mips(rects: { x: number; y: number; w: number; h: number }[] | null): void {
    const g = this.gpu.gl, p = this.gpu.prog('mip', S.MIP)
    for (let l = 1; l < this.levels.length; l++) {
      const a = this.levels[l - 1], b = this.levels[l]
      g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, this.tex.tex)
      // reading exactly one level while writing another is well-defined
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_BASE_LEVEL, l - 1); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAX_LEVEL, l - 1)
      const kx = b.w / this.w, ky = b.h / this.h
      for (const r of rects ?? [{ x: 0, y: 0, w: this.w, h: this.h }]) {
        const x0 = Math.max(0, Math.floor(r.x * kx) - 1), y0 = Math.max(0, Math.floor(r.y * ky) - 1), x1 = Math.min(b.w, Math.ceil((r.x + r.w) * kx) + 1), y1 = Math.min(b.h, Math.ceil((r.y + r.h) * ky) + 1)
        this.gpu.pass(p, this.tex, [x0, y0, x1 - x0, y1 - y0], { uSrc: this.tex }, { uFrom: [a.w, a.h], uTo: [b.w, b.h], uLevel: 0 }, { level: l })
      }
    }
    g.bindTexture(g.TEXTURE_2D, this.tex.tex)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_BASE_LEVEL, 0); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAX_LEVEL, this.levels.length - 1)
  }

  setPatches(patches: HealPatch[], level: PixelLevel): void { this.lift(); this.patches = patches; this.patchLevel = level }
  hasPatches(): boolean { return this.patches.length > 0 }
  /** make the texture match "with heals" or "without heals" */
  heal(on: boolean): void { if (on && this.patches.length) this.lay(); else this.lift() }

  private rects(): { x: number; y: number; w: number; h: number; sx: number; sy: number; rx: number; ry: number; rw: number; rh: number }[] {
    const L = Math.max(this.fullW, this.fullH), size = Math.min(L, LEVEL_LONG[this.patchLevel]), k = this.patchLevel === this.level ? 1 / this.shrunk : Math.max(this.w, this.h) / size
    return this.patches.map((p) => {
      const x = p.x * k, y = p.y * k, w = p.w * k, h = p.h * k, x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y))
      return { sx: p.w, sy: p.h, rx: x, ry: y, rw: w, rh: h, x: x0, y: y0, w: Math.min(this.w, Math.ceil(x + w)) - x0, h: Math.min(this.h, Math.ceil(y + h)) - y0 }
    })
  }
  private lay(): void {
    if (this.applied) return
    this.applied = true
    const g = this.gpu.gl, rs = this.rects(), pp = this.gpu.prog('patch', S.PATCH)
    rs.forEach((r, i) => {
      if (r.w <= 0 || r.h <= 0) return
      const t = this.gpu.tex(r.w, r.h, 'rgba16f', { linear: false })
      this.gpu.target([this.tex]); g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, t.tex)
      g.copyTexSubImage2D(g.TEXTURE_2D, 0, 0, 0, r.x, r.y, r.w, r.h)
      this.backup.push({ t, x: r.x, y: r.y, w: r.w, h: r.h })
      const pt = this.gpu.tex(r.sx, r.sy, 'rgba16f', { data: this.patches[i].data })
      g.enable(g.BLEND); g.blendEquation(g.FUNC_ADD); g.blendFuncSeparate(g.SRC_ALPHA, g.ONE_MINUS_SRC_ALPHA, g.ZERO, g.ONE)
      this.gpu.pass(pp, this.tex, [r.x, r.y, r.w, r.h], { uPatch: pt }, { uRect: [r.rx, r.ry, r.rw, r.rh] }, { blend: true })
      g.disable(g.BLEND)
      this.gpu.free(pt)
    })
    this.mips(rs.length > 40 ? null : rs.filter((r) => r.w > 0 && r.h > 0)); this.touch()
  }
  private lift(): void {
    if (!this.applied) return
    this.applied = false
    const g = this.gpu.gl, list = this.backup.reverse()
    for (const b of list) {
      this.gpu.target([b.t]); g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, this.tex.tex)
      g.copyTexSubImage2D(g.TEXTURE_2D, 0, b.x, b.y, 0, 0, b.w, b.h); this.gpu.free(b.t)
    }
    this.backup = []
    this.mips(list.length > 40 ? null : list); this.touch()
  }

  private lod(w: number): number { return Math.min(this.levels.length - 1, Math.max(0, Math.log2(this.w / w) - 1)) }
  private size(long: number): [number, number] { const k = Math.min(1, long / Math.max(this.fullW, this.fullH)); return [Math.max(1, Math.round(this.fullW * k)), Math.max(1, Math.round(this.fullH * k))] }
  private blur(t: Tex, sigma: number): Tex {
    const tmp = this.gpu.tex(t.w, t.h, 'rgba16f'), p = this.gpu.prog('gauss', S.GAUSS), u = { uTexel: [1 / t.w, 1 / t.h], uSigma: sigma }
    this.gpu.pass(p, tmp, [0, 0, t.w, t.h], { uTex: t }, { ...u, uDir: [1, 0] }); this.gpu.pass(p, t, [0, 0, t.w, t.h], { uTex: tmp }, { ...u, uDir: [0, 1] })
    this.gpu.free(tmp)
    return t
  }
  /** downsampled whole photo for other low-res work (glow). Caller owns nothing: draws straight into its own target */
  lowres(prog: string, frag: () => string, out: Tex, tab: Tex, u: Record<string, number | number[] | Float32Array>): void {
    this.gpu.pass(this.gpu.prog(prog, frag), out, [0, 0, out.w, out.h], { uSrc: this.tex, uTab: tab }, { uTexel: [1 / out.w, 1 / out.h], uLod: this.lod(out.w), uFlat: this.flat, ...u })
  }
  glowSize(long: number): [number, number] { return this.size(long) }
  blurInPlace(t: Tex, sigma: number): Tex { return this.blur(t, sigma) }

  /** edge-aware bases for tone (wide) and clarity (medium): linear models of log luminance */
  guides(tab: Tex): { L: Tex; M: Tex } {
    if (this.guideRev !== this.rev || !this.guideL || !this.guideM) {
      const G = this.gpu
      G.free(this.guideL); G.free(this.guideM)
      const [mw, mh] = this.size(768), [lw, lh] = this.size(320), ab = G.prog('guideAb', S.GUIDE_AB)
      const m = G.tex(mw, mh, 'rgba16f'), l = G.tex(lw, lh, 'rgba16f')
      this.lowres('guideLum', S.GUIDE_LUM, m, tab, {})
      G.pass(G.prog('boxDown', S.BOX_DOWN), l, [0, 0, lw, lh], { uTex: m }, { uTexel: [1 / lw, 1 / lh] })
      const fin = (t: Tex, sigma: number, eps: number) => {
        this.blur(t, sigma)
        const o = G.tex(t.w, t.h, 'rgba16f')
        G.pass(ab, o, [0, 0, t.w, t.h], { uTex: t }, { uEps: eps }); G.free(t)
        return this.blur(o, sigma * 0.8)
      }
      const long = Math.max(mw, mh), ll = Math.max(lw, lh)
      this.guideM = fin(m, long * 0.0125, 0.16); this.guideL = fin(l, ll * 0.028, 0.30)
      this.guideRev = this.rev
    }
    return { L: this.guideL, M: this.guideM }
  }
  hazeMap(tab: Tex): Tex {
    if (this.hazeRev !== this.rev || !this.haze) {
      const G = this.gpu
      G.free(this.haze)
      const [w, h] = this.size(512), a = G.tex(w, h, 'rgba16f'), b = G.tex(w, h, 'rgba16f'), e = G.prog('hazeErode', S.HAZE_ERODE), r = Math.max(2, Math.round(Math.max(w, h) * 0.011)), vp: [number, number, number, number] = [0, 0, w, h]
      this.lowres('hazeMin', S.HAZE_MIN, a, tab, { uAir: this.air })
      G.pass(e, b, vp, { uTex: a }, { uDir: [1, 0], uR: r, uSize: [w, h], uLast: false }); G.pass(e, a, vp, { uTex: b }, { uDir: [0, 1], uR: r, uSize: [w, h], uLast: true })
      this.blur(a, r * 2.2)
      G.pass(G.prog('hazeAb', S.HAZE_AB), b, vp, { uTex: a }, {}); G.free(a)
      this.haze = this.blur(b, r * 1.8); this.hazeRev = this.rev
    }
    return this.haze
  }
  dispose(): void {
    for (const b of this.backup) this.gpu.free(b.t)
    this.backup = []
    this.gpu.free(this.tex); this.gpu.free(this.guideL); this.gpu.free(this.guideM); this.gpu.free(this.haze)
    this.guideL = this.guideM = this.haze = null
  }
}
