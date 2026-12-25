/** One dirty-tracked render graph for one view of the photo. Each stage remembers the inputs it was last drawn with and is skipped when they match. */
import type { EditParams, Mask } from '../types/edits'
import type { PhotoInfo } from '../types/models'
import type { Fmt, Gpu, Tex, UniformValue } from './gl'
import type { Frame, Geometry } from './geometry'
import { LENS_N } from './geometry'
import type { MaskStore } from './masks'
import type { M3, OutSpace } from './math'
import { clamp, flatInverseTable, inv3, num, WORK_TO_OUT, WORK_TO_XYZ } from './math'
import { activeMasks, curveRow, hueRow, maskAdjust, toneParams } from './params'
import * as S from './shaders'
import type { Source } from './source'
import { aiMaskKey } from './types'

export interface LookRef { id: string; tex: WebGLTexture | null; size: number; flat: boolean; rev: number }
export interface GraphInput {
  info: PhotoInfo; src: Source; masks: MaskStore; geo: Geometry; frame: Frame; edit: EditParams
  look: LookRef; standard: LookRef; grain: Tex
  /** texture size to allocate (>= frame); keeps textures alive while zooming */
  alloc: [number, number]
}
export interface FinalOptions {
  out: Tex | null
  /** canvas height when drawing to the canvas (flips y) */ canvasH?: number
  space: OutSpace
  /** 255 dithers for 8 bit; 0 = no dither */ levels: number
  clip?: { shadows: boolean; highlights: boolean }; overlay?: { maskId: string; color: [number, number, number]; opacity: number; solo: boolean } | null
  spot?: number | null; sharpenMask?: boolean; scissor?: [number, number, number, number]
}
const cm = (m: M3): number[] => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]
export const outLuma = (sp: OutSpace): number[] => {
  // luminance weights of the output primaries, from Y = L_work * (out -> work)
  const inv = inv3(WORK_TO_OUT[sp]), y = [WORK_TO_XYZ[3], WORK_TO_XYZ[4], WORK_TO_XYZ[5]], w = [0, 1, 2].map((c) => y[0] * inv[c] + y[1] * inv[3 + c] + y[2] * inv[6 + c]), s = w[0] + w[1] + w[2]
  return w.map((x) => x / s)
}

interface NoisePlan { doC: boolean; doL: boolean; steps: number; lsteps: number; sc: number; tc: number; sy: number; h: number; tl: number; lmax: number; lglob: number; k: number; defringe: number; reach: number }
export function noisePlan(e: EditParams, info: PhotoInfo, s: number, localMax: number): NoisePlan {
  const n = e.detail.noise, sigma = clamp(num(info.noise) || 0.004, 0.0005, 0.08), sv = sigma * 1.178 * Math.min(1, s) ** 0.8
  const c = clamp(num(n.color), 0, 100) / 100, cd = clamp(num(n.colorDetail, 50), 0, 100) / 100, l0 = clamp(num(n.luminance), 0, 100) / 100, l = clamp(l0 + localMax, 0, 1), ld = clamp(num(n.lumDetail, 50), 0, 100) / 100
  const sC = sv * 1.9, soft = 1.5 - cd, R = (8 + 44 * c) * s
  const doC = c > 0 && s > 0.1, doL = l > 0 && s > 0.1, steps = clamp(Math.ceil(Math.log2(R / 4 + 1)), 1, 5), lsteps = clamp(Math.round(Math.log2(Math.max(s, 0.1) * 8)), 1, 3)
  return {
    doC, doL, steps, lsteps, sc: sC * (1.4 + 8 * c) * soft, tc: sC * (1.4 + 4 * c) * soft, sy: Math.max(5 * sv, 0.04),
    h: sv * (0.35 + 4.2 * l ** 1.25), tl: sv * (0.6 + 6.5 * l) * (1.35 - ld), lmax: l, lglob: l0, k: 0.004, defringe: clamp(num(e.lens.defringe), 0, 100) / 100,
    reach: (doC ? 4 * (2 ** steps - 1) + 2 : 0) + (doL ? 2 * (2 ** lsteps - 1) + 1 : 0),
  }
}
/** how many neighbouring output pixels a pixel can depend on: tile padding for export */
export const reach = (e: EditParams, info: PhotoInfo, s: number): number =>
  noisePlan(e, info, s, activeMasks(e).some((m) => num(m.adjust?.noise) > 0) ? 1 : 0).reach + Math.ceil(16 * Math.max(0.5, s)) + 6

export class Graph {
  private T = new Map<string, { t: Tex; used: number; fmt: Fmt }>()
  private keys = new Map<string, string>()
  private weights = new Map<string, { t: Tex; key: string; used: number }>()
  private tick = 0
  private aw = 0; private ah = 0
  private inp!: GraphInput
  private tone!: ReturnType<typeof toneParams>
  /** stage outputs of the last run */
  pix!: Tex; geoTex!: Tex; main!: Tex
  private fine: Tex | null = null
  private maskRev = ''
  /** number of stages redrawn by the last run, for tests and the profiler */
  ran: string[] = []
  constructor(private gpu: Gpu) {}

  private tex(name: string, fmt: Fmt = 'rgba16f', w = this.aw, h = this.ah, linear = true): Tex {
    let e = this.T.get(name)
    if (e && (e.t.w !== w || e.t.h !== h || e.fmt !== fmt)) { this.gpu.free(e.t); this.T.delete(name); e = undefined }
    if (!e) this.T.set(name, (e = { t: this.gpu.tex(w, h, fmt, { linear }), used: 0, fmt }))
    e.used = this.tick
    return e.t
  }
  /** true when the stage must run; remembers the new key */
  private stale(stage: string, key: string): boolean { if (this.keys.get(stage) === key) return false; this.keys.set(stage, key); this.ran.push(stage); return true }
  private lens(): Record<string, UniformValue> { const g = this.inp.geo; return { uOutToLens: g.frameMatrix(this.inp.frame), uHalf: [g.W / 2 / g.hd, g.H / 2 / g.hd] } }
  private vp(): [number, number, number, number] { return [0, 0, this.inp.frame.w, this.inp.frame.h] }

  /** everything up to display-encoded Rec.2020 */
  run(i: GraphInput): void {
    this.inp = i; this.tick++; this.ran = []
    if (i.alloc[0] !== this.aw || i.alloc[1] !== this.ah) {
      this.release(false); this.aw = i.alloc[0]; this.ah = i.alloc[1]
    }
    const { gpu } = this, { frame: f, edit: e, info, src, geo } = i, G = gpu, base = num(info.baselineEv), flat = src.flat
    this.tone = toneParams(e, info)
    // ---- tables
    const tab = this.tex('tab', 'rgba32f', S.TAB_W, S.TAB_H, false)
    if (this.keys.get('t3') === undefined) { this.keys.set('t3', '1'); const r = flatInverseTable(S.TAB_W), d = new Float32Array(S.TAB_W * 4); r.forEach((x, k) => { d[k * 4] = x }); G.sub(tab, 'rgba32f', 0, S.ROW.unroll, S.TAB_W, 1, d) }
    if (this.stale('lensTab', geo.key)) G.sub(tab, 'rgba32f', 0, S.ROW.lens, LENS_N, 1, geo.table)
    if (this.tone.curve && this.stale('curveTab', JSON.stringify(e.curve))) G.sub(tab, 'rgba32f', 0, S.ROW.curves, S.TAB_W, 1, curveRow(e))
    if ((this.tone.hue || this.tone.bw) && this.stale('hueTab', JSON.stringify([e.hsl, e.bw]))) G.sub(tab, 'rgba32f', 0, S.ROW.hue, S.TAB_W, 1, hueRow(e))
    const frameKey = [f.w, f.h, f.s, f.x0, f.y0].join(), geoKey = `${src.rev};${frameKey};${geo.key}`

    // ---- 1 geometry
    this.geoTex = this.tex('geo')
    if (this.stale('geo', geoKey)) G.pass(G.prog('geo', S.GEO), this.geoTex, this.vp(), { uSrc: src.tex, uTab: tab }, { ...this.lens(), uSrcSize: [src.w, src.h], uMaxLod: src.levels.length - 1, uCa: geo.hasCa, uFlat: flat })

    // ---- masks (before noise reduction, which can be driven locally)
    const list = activeMasks(e).filter((m) => m.components.every((c) => c.shape.type !== 'ai' || i.masks.hasAi(aiMaskKey(c.shape.kind, c.shape.point))))
    const used = list.map((m) => ({ m, a: maskAdjust(m.adjust, m.amount) })).filter((x) => x.a) as { m: Mask; a: { adj: number[]; noise: number } }[]
    const masked = used.some((x) => x.a.adj.some((v) => v !== 0)), localNoise = used.reduce((s, x) => Math.max(s, x.a.noise), 0), anyNoise = used.some((x) => x.a.noise !== 0)
    i.masks.baseEv = base
    if (used.length) {
      const items = used.map((x) => ({ ...x, w: this.weight(x.m, geoKey) }))
      this.maskRev = items.map((x) => x.w.key + JSON.stringify(x.a)).join('#') + geoKey
      const g = G.gl
      if (masked) {
        const D = [0, 1, 2, 3].map((k) => this.tex('d' + k))
        if (this.stale('deltas', this.maskRev)) {
          G.target(D); g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT)
          for (const x of items) { const w = this.weight(x.m, geoKey); g.enable(g.BLEND); g.blendEquation(g.FUNC_ADD); g.blendFunc(g.ONE, g.ONE); G.pass(G.prog('maskAcc', S.MASK_ACC), D, this.vp(), { uW: w.t }, { uInvert: x.m.invert, uAdj: x.a.adj }, { blend: true }) }
          g.disable(g.BLEND)
        }
      }
      if (anyNoise) {
        const N = this.tex('dn', 'r16f')
        if (this.stale('noiseMap', this.maskRev)) {
          G.target([N]); g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT)
          for (const x of items) if (x.a.noise) { const w = this.weight(x.m, geoKey); g.enable(g.BLEND); g.blendEquation(g.FUNC_ADD); g.blendFunc(g.ONE, g.ONE); G.pass(G.prog('maskAcc1', S.MASK_ACC1), N, this.vp(), { uW: w.t }, { uInvert: x.m.invert, uAdj: x.a.noise }, { blend: true }) }
          g.disable(g.BLEND)
        }
      }
    } else this.maskRev = ''

    // ---- 2 noise, defringe
    const np = noisePlan(e, info, Math.min(f.s, 4), localNoise), nrOn = np.doC || np.doL || np.defringe > 0
    let pixKey = geoKey
    if (nrOn) {
      pixKey += ';' + JSON.stringify([np, anyNoise ? this.maskRev : ''])
      const nr = this.tex('nr')
      if (this.stale('noise', pixKey)) {
        const reg = [f.w, f.h], hw = Math.ceil(f.w / 2), hh = Math.ceil(f.h / 2), aw = Math.ceil(this.aw / 2), ah = Math.ceil(this.ah / 2)
        let ch: Tex | null = null, lu: Tex | null = null
        if (np.doC) {
          let a = this.tex('c0', 'rgba16f', aw, ah), b = this.tex('c1', 'rgba16f', aw, ah)
          G.pass(G.prog('nrCpack', S.NR_CPACK), a, [0, 0, hw, hh], { uTex: this.geoTex }, { uK: np.k, uReg: reg })
          for (let k = 0; k < np.steps; k++) { G.pass(G.prog('nrChroma', S.NR_CHROMA), b, [0, 0, hw, hh], { uTex: a }, { uK: np.k, uReg: [hw, hh], uStep: 1 << k, uSc: np.sc * 0.8 ** k, uSy: np.sy }); [a, b] = [b, a] }
          ch = a
        }
        if (np.doL) {
          let a = this.tex('l0', 'rg16f'), b = this.tex('l1', 'rg16f')
          G.pass(G.prog('nrLpack', S.NR_LPACK), a, this.vp(), { uTex: this.geoTex }, { uK: np.k, uReg: reg })
          for (let k = 0; k < np.lsteps; k++) { G.pass(G.prog('nrLuma', S.NR_LUMA), b, this.vp(), { uTex: a }, { uK: np.k, uReg: reg, uStep: 1 << k, uH: np.h * 0.75 ** k }); [a, b] = [b, a] }
          lu = a
        }
        G.pass(G.prog('nrCombine', S.NR_COMBINE), nr, this.vp(), { uTex: this.geoTex, uChroma: ch, uLuma: lu, uLocal: anyNoise ? this.tex('dn', 'r16f') : null },
          { uK: np.k, uReg: reg, uHalfReg: [hw, hh], uDoC: np.doC, uDoL: np.doL, uTc: np.tc, uSy: np.sy, uTl: np.tl, uAmt: [np.lglob, anyNoise ? 1 : 0, np.lmax > 0 ? 1 / np.lmax : 0], uDefringe: np.defringe, uScale: f.s })
      }
      this.pix = nr
    } else this.pix = this.geoTex

    // ---- fine detail
    const sh = e.detail.sharpen, locFine = masked && used.some((x) => x.a.adj[13] !== 0), tex = this.tone.pres[1] !== 0 || (masked && used.some((x) => x.a.adj[8] !== 0))
    const hasFine = this.tone.col[2] > 0 || locFine || tex || !!this.wantFine
    let fineKey = ''
    if (hasFine) {
      const t = this.tex('fine'), h = this.tex('fineH'), s = Math.min(f.s, 8), rad = clamp(num(sh.radius, 1), 0.3, 3)
      fineKey = pixKey + JSON.stringify([rad, sh.detail, sh.masking, tex, base])
      if (this.stale('fine', fineKey)) {
        const u = { uBase: 2 ** base, uReg: [f.w, f.h], uTexel: [1 / this.aw, 1 / this.ah], uSigS: Math.max(0.22, rad * 0.78 * s), uSigT: Math.max(0.5, 5.5 * s), uTexture: tex }
        G.pass(G.prog('fineH', S.FINE_H), h, this.vp(), { uTex: this.pix }, u)
        G.pass(G.prog('fineV', S.FINE_V), t, this.vp(), { uTex: h }, { ...u, uDetail: clamp(num(sh.detail), 0, 100) / 100, uMasking: clamp(num(sh.masking), 0, 100) / 100, uSigma: clamp(num(info.noise) || 0.004, 0.0005, 0.08) * Math.min(1, s) ** 0.8, uHf: clamp((s - 0.35) / 0.5, 0, 1) * (s > 1 ? 1 / s : 1) })
      }
      this.fine = t
    } else this.fine = null

    // ---- glow
    const p = this.tone, glow = p.glow[0] > 0 || p.glow[1] > 0
    let glowKey = ''
    if (glow) {
      const [w, h] = src.glowSize(960), [w2, h2] = src.glowSize(256), a = this.tex('g1', 'rgba16f', w, h), b = this.tex('g2', 'rgba16f', w2, h2)
      glowKey = JSON.stringify([src.rev, p.pre, p.exposure + base])
      if (this.stale('glow', glowKey)) {
        src.lowres('glowSrc', S.GLOW_SRC, a, tab, { uPre: cm(p.pre), uGain: 2 ** (p.exposure + base) })
        G.pass(G.prog('boxDown', S.BOX_DOWN), b, [0, 0, w2, h2], { uTex: a }, { uTexel: [1 / w2, 1 / h2] })
        const long = Math.max(w, h); src.blurInPlace(a, long * 0.0045); src.blurInPlace(b, Math.max(w2, h2) * 0.026)
      }
    }

    // ---- 3-7 tone, colour, look
    const gd = src.guides(tab), haze = p.pres[3] !== 0 || (masked && used.some((x) => x.a.adj[10] !== 0)) ? src.hazeMap(tab) : null
    this.main = this.tex('main')
    const mk = JSON.stringify([p, base, i.look.id, i.look.rev, i.standard.rev, !!haze]) + pixKey + fineKey + (masked ? this.maskRev : '') + glowKey + (p.curve ? this.keys.get('curveTab') : '') + (p.hue || p.bw ? this.keys.get('hueTab') : '')
    if (this.stale('main', mk)) {
      const ow = geo.outW * f.s, oh = geo.outH * f.s, rr = Math.max(0, p.vig[1]), m = Math.sqrt(ow * oh), hx = (ow + (m - ow) * rr) / 2, hy = (oh + (m - oh) * rr) / 2
      const three: Record<string, WebGLTexture> = {}, any = i.look.tex ?? i.standard.tex ?? this.dummy3d()
      three.uLookA = i.look.tex ?? any; three.uLookB = i.standard.tex ?? any
      G.pass(G.prog('main', S.MAIN), this.main, this.vp(), {
        uPix: this.pix, uTab: tab, uFine: this.fine, uBaseL: gd.L, uBaseM: gd.M, uHaze: haze, uGlow1: glow ? this.tex('g1', 'rgba16f', ...src.glowSize(960)) : null, uGlow2: glow ? this.tex('g2', 'rgba16f', ...src.glowSize(256)) : null,
        ...Object.fromEntries([0, 1, 2, 3].map((k) => ['uD' + k, masked ? this.tex('d' + k) : null])),
      }, {
        ...this.lens(), uMasked: masked, uPre: cm(p.pre), uEv: p.exposure + base, uBaseEv: base, uTone: p.tone, uPres: p.pres, uCol: p.col, uAir: src.air, uGlow: p.glow, uHue: p.hue, uBw: p.bw, uCurve: p.curve, uHasFine: hasFine,
        uLook: i.look.id === i.standard.id ? 1 : p.look, uLookNA: i.look.size, uLookNB: i.standard.size, uLookFlat: i.look.flat, uFlatBase: i.standard.flat,
        uGrade: p.grade, uGradeR: p.gradeR, uFade: p.fade, uVig: p.vig, uVigR: p.vigR, uOutMap: [f.x0 - ow / 2, f.y0 - oh / 2, 1 / hx, 1 / hy],
      }, { target3d: three })
    }
    this.gc()
  }
  /** set when a debug view needs the sharpening signal even at amount 0 */
  wantFine = false
  private d3: WebGLTexture | null = null
  private dummy3d(): WebGLTexture { const g = this.gpu.gl; if (!this.d3) { this.d3 = g.createTexture()!; g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_3D, this.d3); g.texStorage3D(g.TEXTURE_3D, 1, g.RGBA16F, 2, 2, 2) } return this.d3 }

  /** cached weight of one mask at view resolution */
  weight(m: Mask, geoKey?: string): { t: Tex; key: string } {
    const i = this.inp, key = i.masks.prepare(m) + (geoKey ?? this.keys.get('geo'))
    let w = this.weights.get(m.id)
    if (!w) {
      if (this.weights.size >= 8) { const old = [...this.weights.entries()].sort((a, b) => a[1].used - b[1].used)[0]; this.gpu.free(old[1].t); this.weights.delete(old[0]) }
      this.weights.set(m.id, (w = { t: this.gpu.tex(this.aw, this.ah, 'r16f'), key: '', used: 0 }))
    }
    w.used = this.tick
    if (w.key !== key) { w.key = key; this.ran.push('mask'); i.masks.draw(m, w.t, i.frame.w, i.frame.h, this.geoTex, this.tex('tab', 'rgba32f', S.TAB_W, S.TAB_H, false), this.lens(), num(i.info.baselineEv)) }
    return w
  }

  /** grain, gamut mapping, transfer curve, overlays */
  finish(o: FinalOptions): void {
    const { frame: f, edit: e, info } = this.inp, gr = e.effects.grain, amt = clamp(num(gr.amount), 0, 100) / 100, onCanvas = o.canvasH !== undefined
    const mask = o.overlay ? e.masks?.find((m) => m.id === o.overlay!.maskId) : undefined, w = mask?.components?.length ? this.weight(mask) : null
    const vp: [number, number, number, number] = onCanvas ? [f.ox, o.canvasH! - f.oy - f.h, f.w, f.h] : [0, 0, f.w, f.h]
    this.gpu.pass(this.gpu.prog('final', S.FINAL), o.out, vp, { uTex: this.main, uGrain: this.inp.grain, uMask: w?.t ?? null, uFine: this.fine, uPix: this.pix }, {
      uOrg: [vp[0], vp[1]], uFlipH: onCanvas ? f.h : 0, uToOut: cm(WORK_TO_OUT[o.space]), uOutLuma: outLuma(o.space), uAdobe: o.space === 'adobe-rgb', uSoft: !this.inp.src.flat, uLevels: o.levels, uPos: [f.x0, f.y0], uS: f.s,
      uGr: [amt * 0.105, clamp(num(gr.roughness, 50), 0, 100) / 100, 1 / (0.75 + 2.6 * (clamp(num(gr.size, 25), 0, 100) / 100) ** 1.2), amt > 0 ? 1 : 0],
      uClip: [o.clip?.shadows ? 1 : 0, o.clip?.highlights ? 1 : 0], uOver: w && o.overlay && !o.overlay.solo ? [...o.overlay.color, o.overlay.opacity] : [0, 0, 0, 0], uInvert: !!mask?.invert,
      uMode: w && o.overlay?.solo ? 1 : o.sharpenMask && this.fine ? 2 : o.spot != null ? 3 : 0, uSpot: clamp(num(o.spot ?? 0), 0, 1), uReg: [f.w, f.h], uPixelBase: 2 ** num(info.baselineEv),
    }, { scissor: o.scissor })
  }
  private gc(): void {
    for (const [k, v] of this.T) if (this.tick - v.used > 40) { this.gpu.free(v.t); this.T.delete(k); if (/^d\d$/.test(k)) this.keys.delete('deltas'); if (k === 'dn') this.keys.delete('noiseMap'); if (k === 'fine') this.keys.delete('fine'); if (k === 'nr') this.keys.delete('noise'); if (/^g\d$/.test(k)) this.keys.delete('glow') }
    for (const [k, v] of this.weights) if (this.tick - v.used > 40) { this.gpu.free(v.t); this.weights.delete(k) }
  }
  release(all = true): void {
    for (const [k, v] of this.T) if (all || k !== 'tab') { this.gpu.free(v.t); this.T.delete(k) }
    for (const v of this.weights.values()) this.gpu.free(v.t)
    this.weights.clear()
    for (const k of [...this.keys.keys()]) if (all || !/Tab$|^t3$/.test(k)) this.keys.delete(k)
    if (all && this.d3) { this.gpu.gl.deleteTexture(this.d3); this.d3 = null }
  }
}
