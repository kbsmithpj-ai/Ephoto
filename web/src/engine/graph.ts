/** One dirty-tracked render graph for one view of the photo. Each stage remembers the inputs it was last drawn with and is skipped when they match. */
import type { EditParams, Mask } from '../types/edits'
import type { PhotoInfo } from '../types/models'
import type { Box, Fmt, Gpu, ProgramName, Tex, Uniforms, UniformValue } from './gl'
import type { Frame, Geometry } from './geometry'
import type { MaskStore } from './masks'
import type { M3, OutSpace } from './math'
import { clamp, inv3, num, TAB_W, unrollTable, WORK_TO_OUT, WORK_TO_XYZ } from './math'
import { activeMasks, curveRow, hueRow, maskAdjust, pct, toneParams } from './params'
import { ROW } from './shaders'
import type { Source } from './source'
import { aiMaskKey } from './types'

/** a look's LUT on the GPU. null = the plain curve used for files that arrive already rendered */
export interface LookRef { id: string; lut: Tex | null }
export interface GraphInput {
  info: PhotoInfo; src: Source; masks: MaskStore; geo: Geometry; frame: Frame; edit: EditParams
  look: LookRef; standard: LookRef; /** null when the edit has no grain */ grain: Tex | null
  /** texture size to allocate (>= frame); keeps textures alive while zooming */
  alloc: [number, number]
}
export interface FinalOptions {
  out: Tex | null
  /** canvas height when drawing to the canvas (flips y) */ canvasH?: number
  space: OutSpace
  /** 255 dithers for 8 bit; 0 = no dither */ levels: number
  clip?: { shadows: boolean; highlights: boolean }; /** id of the mask to show in red */ overlay?: string
  spot?: number; sharpenMask?: boolean; scissor?: Box
}
const cm = (m: M3): number[] => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]
export const outLuma = (sp: OutSpace): number[] => {
  // luminance weights of the output primaries, from Y = L_work * (out -> work)
  const inv = inv3(WORK_TO_OUT[sp]), y = [WORK_TO_XYZ[3], WORK_TO_XYZ[4], WORK_TO_XYZ[5]], w = [0, 1, 2].map((c) => y[0] * inv[c] + y[1] * inv[3 + c] + y[2] * inv[6 + c]), s = w[0] + w[1] + w[2]
  return w.map((x) => x / s)
}

const noiseOf = (info: PhotoInfo) => clamp(num(info.noise) || 0.004, 0.0005, 0.08)
function noisePlan(e: EditParams, info: PhotoInfo, s: number, localMax: number) {
  const n = e.detail.noise, sv = noiseOf(info) * 1.178 * Math.min(1, s) ** 0.8, c = pct(n.color, 0), l0 = pct(n.luminance, 0), l = clamp(l0 + localMax, 0, 1)
  const sC = sv * 1.9, soft = 1.5 - pct(n.colorDetail, 0, 100, 50), R = (8 + 44 * c) * s
  const doC = c > 0 && s > 0.1, doL = l > 0 && s > 0.1, steps = clamp(Math.ceil(Math.log2(R / 4 + 1)), 1, 5), lsteps = clamp(Math.round(Math.log2(Math.max(s, 0.1) * 8)), 1, 3)
  return {
    doC, doL, steps, lsteps, sc: sC * (1.4 + 8 * c) * soft, tc: sC * (1.4 + 4 * c) * soft, sy: Math.max(5 * sv, 0.04),
    h: sv * (0.35 + 4.2 * l ** 1.25), tl: sv * (0.6 + 6.5 * l) * (1.35 - pct(n.lumDetail, 0, 100, 50)), lmax: l, lglob: l0, k: 0.004, defringe: pct(e.lens.defringe, 0),
    reach: (doC ? 4 * (2 ** steps - 1) + 2 : 0) + (doL ? 2 * (2 ** lsteps - 1) + 1 : 0),
  }
}
/** how many neighbouring output pixels a pixel can depend on: tile padding for export */
export const reach = (e: EditParams, info: PhotoInfo, s: number): number =>
  noisePlan(e, info, s, activeMasks(e).some((m) => num(m.adjust?.noise) > 0) ? 1 : 0).reach + Math.ceil(16 * Math.max(0.5, s)) + 6

export class Graph {
  /** textures by name, least recently used first */
  private T = new Map<string, { t: Tex; used: number; fmt: Fmt }>()
  /** what each row of the lookup table texture holds */
  private rows: string[] = []
  private tick = 0
  private aw = 0; private ah = 0
  private inp!: GraphInput
  /** stage outputs of the last run */
  geoTex!: Tex
  private pix!: Tex; private main!: Tex; private fine: Tex | null = null
  /** set when a debug view needs the sharpening signal even at amount 0 */
  wantFine = false
  constructor(private gpu: Gpu) {}

  private tex(name: string, fmt: Fmt = 'rgba16f', w = this.aw, h = this.ah, linear = true): Tex {
    let e = this.T.get(name)
    if (e && (e.t.w !== w || e.t.h !== h || e.fmt !== fmt)) { this.drop(name); e = undefined }
    e ??= { t: this.gpu.tex(w, h, fmt, { linear }), used: 0, fmt }
    e.used = this.tick
    this.T.delete(name); this.T.set(name, e)
    return e.t
  }
  private drop(name: string): void { this.gpu.free(this.T.get(name)?.t); this.T.delete(name) }
  /** true when a stage has to draw its texture again; remembers the new key */
  private stale(t: Tex, key: string): boolean { if (t.key === key) return false; t.key = key; return true }
  private tab(): Tex { return this.tex('tab', 'rgba32f', TAB_W, Object.keys(ROW).length, false) }
  private row(row: number, key: string, make: () => Float32Array): void { if (this.rows[row] !== key) { this.rows[row] = key; this.gpu.sub(this.tab(), 'rgba32f', row, 1, make()) } }
  private lens(): Uniforms { const g = this.inp.geo; return { uOutToLens: g.frameMatrix(this.inp.frame), uHalf: [g.W / 2 / g.hd, g.H / 2 / g.hd] } }

  /** everything up to display-encoded Rec.2020 */
  run(i: GraphInput): void {
    this.inp = i; this.tick++
    if (i.alloc[0] !== this.aw || i.alloc[1] !== this.ah) { this.release(false); [this.aw, this.ah] = i.alloc }
    const { gpu: G } = this, { frame: f, edit: e, info, src, geo } = i, base = num(info.baselineEv), p = toneParams(e, info), box: Box = [0, 0, f.w, f.h], reg = [f.w, f.h]
    // ---- tables
    const tab = this.tab()
    this.row(ROW.unroll, 'fixed', () => { const d = new Float32Array(TAB_W * 4); unrollTable().forEach((x, k) => { d[k * 4] = x }); return d })
    this.row(ROW.lens, geo.key, () => geo.table)
    if (p.curve) this.row(ROW.curves, JSON.stringify(e.curve), () => curveRow(e))
    if (p.hue || p.bw) this.row(ROW.hue, JSON.stringify([e.hsl, e.bw]), () => hueRow(e))

    // ---- 1 geometry
    const geoKey = `${src.rev};${[f.w, f.h, f.s, f.x0, f.y0].join()};${geo.key}`, geoTex = (this.geoTex = this.tex('geo'))
    if (this.stale(geoTex, geoKey)) G.pass('GEO', geoTex, box, { uSrc: src.tex, uTab: tab }, { ...this.lens(), uSrcSize: [src.w, src.h], uMaxLod: src.levels.length - 1, uCa: geo.hasCa, uFlat: src.flat })

    // ---- masks (before noise reduction, which can be driven locally)
    const used = activeMasks(e).filter((m) => m.components.every((c) => c.shape.type !== 'ai' || i.masks.hasAi(aiMaskKey(c.shape.kind, c.shape.point))))
      .flatMap((m) => { const a = maskAdjust(m.adjust, m.amount); return a ? [{ m, ...a, key: i.masks.describe(m) }] : [] })
    const local = (k: number) => used.some((x) => x.adj[k] !== 0), masked = used.some((x) => x.adj.some((v) => v !== 0)), localNoise = used.reduce((s, x) => Math.max(s, x.noise), 0), anyNoise = used.some((x) => x.noise !== 0)
    const maskKey = used.length ? used.map((x) => x.key + JSON.stringify([x.adj, x.noise])).join('#') + geoKey : ''
    const add = (name: ProgramName, out: Tex[], of: (x: (typeof used)[0]) => UniformValue) => {
      if (!this.stale(out[0], maskKey)) return
      G.clear(out)
      for (const x of used) if (of(x)) G.pass(name, out, box, { uW: this.weight(x.m, x.key) }, { uInvert: x.m.invert, uAdj: of(x) }, { blend: ['ONE', 'ONE'] })
    }
    const D = masked ? [0, 1, 2, 3].map((k) => this.tex('d' + k)) : [], noiseMap = anyNoise ? this.tex('dn', 'r16f') : null
    if (masked) add('MASK_ACC', D, (x) => x.adj)
    if (noiseMap) add('MASK_ACC1', [noiseMap], (x) => x.noise)

    // ---- 2 noise, defringe
    const np = noisePlan(e, info, Math.min(f.s, 4), localNoise)
    let pixKey = geoKey
    this.pix = geoTex
    if (np.doC || np.doL || np.defringe > 0) {
      pixKey += ';' + JSON.stringify([np, noiseMap && maskKey])
      const nr = (this.pix = this.tex('nr'))
      if (this.stale(nr, pixKey)) {
        const half = [Math.ceil(f.w / 2), Math.ceil(f.h / 2)]
        /** pack the picture, then smooth it in widening steps between two textures; returns the last one */
        const smooth = (pack: ProgramName, step: ProgramName, pair: [Tex, Tex], [w, h]: number[], steps: number, u: (k: number) => Uniforms): Tex => {
          let [a, b] = pair
          G.pass(pack, a, [0, 0, w, h], { uTex: geoTex }, { uK: np.k, uReg: reg })
          for (let k = 0; k < steps; k++) { G.pass(step, b, [0, 0, w, h], { uTex: a }, { uK: np.k, uReg: [w, h], uStep: 1 << k, ...u(k) }); [a, b] = [b, a] }
          return a
        }
        const c = (name: string) => this.tex(name, 'rgba16f', Math.ceil(this.aw / 2), Math.ceil(this.ah / 2))
        const chroma = np.doC ? smooth('NR_CPACK', 'NR_CHROMA', [c('c0'), c('c1')], half, np.steps, (k) => ({ uSc: np.sc * 0.8 ** k, uSy: np.sy })) : null
        const luma = np.doL ? smooth('NR_LPACK', 'NR_LUMA', [this.tex('l0', 'rg16f'), this.tex('l1', 'rg16f')], reg, np.lsteps, (k) => ({ uH: np.h * 0.75 ** k })) : null
        G.pass('NR_COMBINE', nr, box, { uTex: geoTex, uChroma: chroma, uLuma: luma, uLocal: noiseMap },
          { uK: np.k, uReg: reg, uHalfReg: half, uDoC: np.doC, uDoL: np.doL, uTc: np.tc, uSy: np.sy, uTl: np.tl, uAmt: [np.lglob, anyNoise ? 1 : 0, np.lmax > 0 ? 1 / np.lmax : 0], uDefringe: np.defringe, uScale: f.s })
      }
    }

    // ---- fine detail
    const sh = e.detail.sharpen, texture = p.pres[1] !== 0 || local(8), hasFine = p.col[2] > 0 || local(13) || texture || this.wantFine
    const fine = (this.fine = hasFine ? this.tex('fine') : null)
    if (fine) {
      const h = this.tex('fineH'), s = Math.min(f.s, 8), rad = clamp(num(sh.radius, 1), 0.3, 3)
      if (this.stale(fine, pixKey + JSON.stringify([rad, sh.detail, sh.masking, texture, base]))) {
        const u = { uBase: 2 ** base, uReg: reg, uTexel: [1 / this.aw, 1 / this.ah], uSigS: Math.max(0.22, rad * 0.78 * s), uSigT: Math.max(0.5, 5.5 * s), uTexture: texture }
        G.pass('FINE_H', h, box, { uTex: this.pix }, u)
        G.pass('FINE_V', fine, box, { uTex: h }, { ...u, uDetail: pct(sh.detail, 0), uMasking: pct(sh.masking, 0), uSigma: noiseOf(info) * Math.min(1, s) ** 0.8, uHf: clamp((s - 0.35) / 0.5, 0, 1) * (s > 1 ? 1 / s : 1) })
      }
    }

    // ---- glow
    const [g1, g2] = p.glow[0] > 0 || p.glow[1] > 0 ? ([['g1', 960], ['g2', 256]] as const).map(([name, long]) => this.tex(name, 'rgba16f', ...src.size(long))) : [null, null]
    if (g1 && g2 && this.stale(g1, JSON.stringify([src.rev, p.pre, p.exposure + base]))) {
      src.lowres('GLOW_SRC', g1, tab, { uPre: cm(p.pre), uGain: 2 ** (p.exposure + base) })
      G.pass('BOX_DOWN', g2, [0, 0, g2.w, g2.h], { uTex: g1 }, { uTexel: [1 / g2.w, 1 / g2.h] })
      src.blur(g1, Math.max(g1.w, g1.h) * 0.0045); src.blur(g2, Math.max(g2.w, g2.h) * 0.026)
    }

    // ---- 3-7 tone, colour, look
    const guide = src.guides(tab), haze = p.pres[3] !== 0 || local(10) ? src.hazeMap(tab) : null, main = (this.main = this.tex('main'))
    if (this.stale(main, [JSON.stringify([p, base, i.look.id, i.look.lut?.id, i.standard.lut?.id, !!haze]), pixKey, fine?.key, masked && maskKey, g1?.key, p.curve && this.rows[ROW.curves], (p.hue || p.bw) && this.rows[ROW.hue]].join('|'))) {
      const ow = geo.outW * f.s, oh = geo.outH * f.s, rr = Math.max(0, p.vig[1]), m = Math.sqrt(ow * oh), hx = (ow + (m - ow) * rr) / 2, hy = (oh + (m - oh) * rr) / 2
      G.pass('MAIN', main, box, {
        uPix: this.pix, uTab: tab, uFine: fine, uBaseL: guide.L, uBaseM: guide.M, uHaze: haze, uGlow1: g1, uGlow2: g2, uD0: D[0], uD1: D[1], uD2: D[2], uD3: D[3],
        uLookA: i.look.lut ?? G.zero3d, uLookB: i.standard.lut ?? G.zero3d,
      }, {
        ...this.lens(), uMasked: masked, uPre: cm(p.pre), uEv: p.exposure + base, uBaseEv: base, uTone: p.tone, uPres: p.pres, uCol: p.col, uAir: src.air, uGlow: p.glow, uHue: p.hue, uBw: p.bw, uCurve: p.curve, uHasFine: hasFine,
        uLook: i.look.id === i.standard.id ? 1 : p.look, uLookNA: i.look.lut?.w ?? 2, uLookNB: i.standard.lut?.w ?? 2, uLookFlat: !i.look.lut, uFlatBase: !i.standard.lut,
        uGrade: p.grade, uGradeR: p.gradeR, uFade: p.fade, uVig: p.vig, uVigR: p.vigR, uOutMap: [f.x0 - ow / 2, f.y0 - oh / 2, 1 / hx, 1 / hy],
      })
    }
    for (const [k, v] of this.T) if (this.tick - v.used > 40) this.drop(k)
  }

  /** weight of one mask at view resolution. Up to eight are kept */
  private weight(m: Mask, key: string): Tex {
    const { masks, frame: f, info } = this.inp, name = 'w:' + m.id, kept = [...this.T.keys()].filter((k) => k.startsWith('w:'))
    if (kept.length >= 8 && !kept.includes(name)) this.drop(kept[0])
    const t = this.tex(name, 'r16f')
    if (this.stale(t, key + this.geoTex.key)) masks.draw(m, t, [0, 0, f.w, f.h], this.geoTex, this.tab(), this.lens(), num(info.baselineEv))
    return t
  }

  /** grain, gamut mapping, transfer curve, overlays */
  finish(o: FinalOptions): void {
    const { frame: f, edit: e, info, src, grain, masks } = this.inp, gr = e.effects.grain, onCanvas = o.canvasH !== undefined, mask = e.masks?.find((m) => m.id === o.overlay && m.components?.length)
    const box: Box = onCanvas ? [f.ox, o.canvasH! - f.oy - f.h, f.w, f.h] : [0, 0, f.w, f.h]
    this.gpu.pass('FINAL', o.out, box, { uTex: this.main, uGrain: grain, uMask: mask ? this.weight(mask, masks.describe(mask)) : null, uFine: this.fine, uPix: this.pix }, {
      uOrg: [box[0], box[1]], uFlipH: onCanvas ? f.h : 0, uToOut: cm(WORK_TO_OUT[o.space]), uOutLuma: outLuma(o.space), uAdobe: o.space === 'adobe-rgb', uSoft: !src.flat, uLevels: o.levels, uPos: [f.x0, f.y0], uS: f.s,
      uGr: [pct(gr.amount, 0) * 0.105, pct(gr.roughness, 0, 100, 50), 1 / (0.75 + 2.6 * pct(gr.size, 0, 100, 25) ** 1.2), grain ? 1 : 0],
      uClip: [o.clip?.shadows ? 1 : 0, o.clip?.highlights ? 1 : 0], uOver: !!mask, uInvert: !!mask?.invert,
      uMode: o.sharpenMask && this.fine ? 1 : o.spot != null ? 2 : 0, uSpot: clamp(num(o.spot), 0, 1), uReg: [f.w, f.h], uPixelBase: 2 ** num(info.baselineEv),
    }, { scissor: o.scissor })
  }
  /** `all` = false keeps the lookup tables, which don't depend on the view's size */
  release(all = true): void {
    for (const k of [...this.T.keys()]) if (all || k !== 'tab') this.drop(k)
    if (all) this.rows = []
  }
}
