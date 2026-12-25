/** Mask weights: brush rasters in source space (incremental), then one weight texture per mask at view resolution. */
import type { BrushStroke, Mask, MaskComponent } from '../types/edits'
import type { AiMask } from '../types/models'
import type { Gpu, Tex, UniformValue } from './gl'
import { clamp, num, toOklab } from './math'
import * as S from './shaders'
import { aiMaskKey } from './types'

const BRUSH_LONG = 2048

interface StrokeSig { n: number; r: number; f: number; fl: number; e: boolean; a: number; b: number; c: number }
const sig = (s: BrushStroke): StrokeSig => { const p = s.pts, n = p.length; return { n, r: s.r, f: s.feather, fl: s.flow, e: !!s.erase, a: (p[0] ?? 0) + 3 * (p[1] ?? 0), b: (p[n - 3] ?? 0) + 3 * (p[n - 2] ?? 0), c: p[(n >> 1) - ((n >> 1) % 3)] ?? 0 } }
const same = (x: StrokeSig, y: StrokeSig) => x.n === y.n && sameStyle(x, y) && x.b === y.b && x.c === y.c
const sameStyle = (x: StrokeSig, y: StrokeSig) => x.r === y.r && x.f === y.f && x.fl === y.fl && x.e === y.e && x.a === y.a

/**
 * One brush component. Finished strokes live in `acc`; the newest stroke stays separate in `live` where its segments are
 * max-blended, so a stroke has even density and adding points only draws the new segments.
 */
class Brush {
  acc: Tex; live: Tex; erase = false; rev = 0; used = 0
  private done: StrokeSig[] = []
  private cur: StrokeSig | null = null
  private drawn = 0
  /** last point already drawn of the live stroke, to notice rewrites */
  private tail: [number, number] = [NaN, NaN]
  constructor(private gpu: Gpu, private inst: { vao: WebGLVertexArrayObject; buf: WebGLBuffer }, readonly w: number, readonly h: number) {
    this.acc = gpu.tex(w, h, 'r16f'); this.live = gpu.tex(w, h, 'r16f'); this.clear(this.acc); this.clear(this.live)
  }
  private clear(t: Tex): void { const g = this.gpu.gl; this.gpu.target([t]); g.disable(g.SCISSOR_TEST); g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT) }
  update(strokes: BrushStroke[]): void {
    const list = strokes.filter((s) => s && Array.isArray(s.pts) && s.pts.length >= 3), sigs = list.map(sig), n = list.length
    const prefixOk = this.done.length <= Math.max(0, n) && this.done.every((d, i) => i < n && same(d, sigs[i]))
    if (!prefixOk) { this.clear(this.acc); this.clear(this.live); this.done = []; this.cur = null; this.drawn = 0; this.rev++ }
    for (let i = this.done.length; i < n; i++) {
      const s = list[i], g = sigs[i], p = s.pts, at = (this.drawn - 1) * 3
      const grows = this.cur && sameStyle(this.cur, g) && g.n >= this.cur.n && (this.drawn === 0 || (p[at] === this.tail[0] && p[at + 1] === this.tail[1]))
      if (this.cur && !grows) { this.clear(this.live); this.drawn = 0; this.rev++ }
      this.cur = g; this.erase = g.e
      const pts = Math.floor(p.length / 3)
      if (this.drawn < pts) { this.segments(s, Math.max(0, this.drawn - 1), pts); this.drawn = pts; this.tail = [p[(pts - 1) * 3], p[(pts - 1) * 3 + 1]]; this.rev++ }
      if (i < n - 1) this.commit()
    }
    if (n === this.done.length && this.cur) { /* newest stroke was removed: done covers everything */ this.clear(this.live); this.cur = null; this.drawn = 0; this.rev++ }
  }
  private commit(): void {
    const g = this.gpu.gl
    g.enable(g.BLEND); g.blendEquation(g.FUNC_ADD)
    if (this.erase) g.blendFunc(g.ZERO, g.ONE_MINUS_SRC_COLOR); else g.blendFunc(g.ONE_MINUS_DST_COLOR, g.ONE)
    this.gpu.pass(this.gpu.prog('blit', S.BLIT), this.acc, [0, 0, this.w, this.h], { uTex: this.live }, {}, { blend: true })
    g.disable(g.BLEND)
    this.done.push(this.cur!); this.cur = null; this.drawn = 0; this.clear(this.live)
  }
  private segments(s: BrushStroke, from: number, to: number): void {
    const g = this.gpu.gl, long = Math.max(this.w, this.h), n = Math.max(1, to - from - 1), d = new Float32Array(n * 6), at = (i: number) => { const p = s.pts, j = Math.min(i, to - 1) * 3; return [num(p[j]) * this.w, num(p[j + 1]) * this.h, clamp(num(p[j + 2], 1), 0, 1)] }
    for (let i = 0; i < n; i++) { d.set(at(from + i), i * 6); d.set(at(from + i + 1), i * 6 + 3) }
    this.gpu.target([this.live]); g.viewport(0, 0, this.w, this.h)
    g.bindVertexArray(this.inst.vao); g.bindBuffer(g.ARRAY_BUFFER, this.inst.buf); g.bufferData(g.ARRAY_BUFFER, d, g.STREAM_DRAW)
    g.enable(g.BLEND); g.blendEquation(g.MAX); g.blendFunc(g.ONE, g.ONE)
    this.gpu.prog('brush', S.BRUSH_FRAG, S.BRUSH_VERT).use({ uSize: [this.w, this.h], uR: Math.max(0.5, num(s.r) * long), uFeather: clamp(num(s.feather), 0, 1), uFlow: clamp(num(s.flow, 1), 0, 1) })
    g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, n)
    g.blendEquation(g.FUNC_ADD); g.disable(g.BLEND); g.bindVertexArray(null); this.gpu.restoreVao()
  }
  dispose(): void { this.gpu.free(this.acc); this.gpu.free(this.live) }
}

/** shared by all views of a photo */
export class MaskStore {
  private ai = new Map<string, { t: Tex; rev: number }>()
  private brushes = new Map<string, Brush>()
  private inst: { vao: WebGLVertexArrayObject; buf: WebGLBuffer }
  private tick = 0; private aiRev = 1
  constructor(private gpu: Gpu, private W: number, private H: number) {
    const g = gpu.gl, vao = g.createVertexArray()!, buf = g.createBuffer()!
    g.bindVertexArray(vao); g.bindBuffer(g.ARRAY_BUFFER, buf)
    for (const i of [0, 1]) { g.enableVertexAttribArray(i); g.vertexAttribPointer(i, 3, g.FLOAT, false, 24, i * 12); g.vertexAttribDivisor(i, 1) }
    gpu.restoreVao()
    this.inst = { vao, buf }
  }
  setAi(key: string, m: AiMask): void { this.gpu.free(this.ai.get(key)?.t); this.ai.set(key, { t: this.gpu.tex(m.width, m.height, 'r8', { data: m.data }), rev: this.aiRev++ }) }
  hasAi(key: string): boolean { return this.ai.has(key) }

  /** bring rasters up to date and describe the component so callers can tell when it changed */
  prepare(m: Mask): string {
    this.tick++
    return m.components.map((c) => {
      const s = c.shape, head = `${c.op}${c.invert ? '!' : ''}`
      if (s.type === 'brush') { const b = this.brush(c.id); b.update(s.strokes ?? []); return `${head}b${c.id}:${b.rev}:${b.erase}` }
      if (s.type === 'ai') { const k = aiMaskKey(s.kind, s.point); return `${head}a${k}:${this.ai.get(k)?.rev ?? 0}` }
      return head + JSON.stringify(s)
    }).join('|') + (m.invert ? '~' : '')
  }
  private brush(id: string): Brush {
    let b = this.brushes.get(id)
    if (!b) {
      const k = Math.min(1, BRUSH_LONG / Math.max(this.W, this.H))
      this.brushes.set(id, (b = new Brush(this.gpu, this.inst, Math.max(1, Math.round(this.W * k)), Math.max(1, Math.round(this.H * k)))))
      // keep rasters for recently used masks only
      if (this.brushes.size > 12) { const old = [...this.brushes.entries()].filter(([k2]) => k2 !== id).sort((x, y) => x[1].used - y[1].used)[0]; old[1].dispose(); this.brushes.delete(old[0]) }
    }
    b.used = this.tick
    return b
  }
  /** draw one mask's combined weight into `out` (r16f, region sized) */
  draw(m: Mask, out: Tex, w: number, h: number, pix: Tex, tab: Tex, lens: Record<string, UniformValue>, baseEv: number): void {
    const g = this.gpu.gl, p = this.gpu.prog('maskShape', S.MASK_SHAPE), first = m.components[0], k = Math.max(this.W, this.H), start = first.op === 'add' ? 0 : 1
    this.gpu.target([out]); g.clearColor(start, start, start, start); g.clear(g.COLOR_BUFFER_BIT)
    for (const c of m.components) {
      const u = this.shape(c)
      if (!u) continue
      g.enable(g.BLEND); g.blendEquation(g.FUNC_ADD)
      if (c.op === 'subtract') g.blendFunc(g.ZERO, g.ONE_MINUS_SRC_COLOR); else if (c.op === 'intersect') g.blendFunc(g.ZERO, g.SRC_COLOR); else g.blendFunc(g.ONE_MINUS_DST_COLOR, g.ONE)
      this.gpu.pass(p, out, [0, 0, w, h], { uPix: pix, uTab: tab, uA: u.a ?? null, uB: u.b ?? null }, { ...lens, uInvert: c.invert, uLong: [this.W / k, this.H / k], uBaseEv: baseEv, ...u.u }, { blend: true })
    }
    g.disable(g.BLEND)
  }
  private shape(c: MaskComponent): { a?: Tex; b?: Tex; u: Record<string, UniformValue> } | null {
    const s = c.shape
    switch (s.type) {
      case 'brush': { const b = this.brush(c.id); return { a: b.acc, b: b.live, u: { uKind: 0, uErase: b.erase ? 1 : 0 } } }
      case 'linear': return { u: { uKind: 1, uP: [num(s.x0), num(s.y0), num(s.x1), num(s.y1)] } }
      case 'radial': { const a = num(s.angle) * Math.PI / 180; return { u: { uKind: 2, uP: [num(s.cx), num(s.cy), Math.max(1e-5, num(s.rx)), Math.max(1e-5, num(s.ry))], uQ: [Math.cos(a), Math.sin(a), clamp(num(s.feather), 0, 1), 0] } } }
      case 'luminance': return { u: { uKind: 3, uP: [num(s.lo), num(s.hi, 1), clamp(num(s.feather), 0, 1), 0] } }
      case 'color': {
        const list = (s.samples ?? []).filter((x) => Array.isArray(x) && x.every(Number.isFinite)).slice(0, 8)
        if (!list.length) return { u: { uKind: 4, uCount: 0, uP: [0, 0, 0, 0] } }
        const e = 2 ** (this.baseEv / 3), v = new Float32Array(24)
        list.forEach((x, i) => v.set(toOklab(x).map((q) => q * e), i * 3))
        return { u: { uKind: 4, uCount: list.length, uSamples: v, uP: [clamp(num(s.tolerance), 0, 1), 0, 0, 0] } }
      }
      default: { const a = this.ai.get(aiMaskKey(s.kind, s.point)); return a ? { a: a.t, u: { uKind: 5 } } : null /* still loading: leave the mask as it is */ }
    }
  }
  baseEv = 0
  dispose(): void {
    const g = this.gpu.gl
    for (const a of this.ai.values()) this.gpu.free(a.t)
    for (const b of this.brushes.values()) b.dispose()
    this.ai.clear(); this.brushes.clear(); g.deleteVertexArray(this.inst.vao); g.deleteBuffer(this.inst.buf)
  }
}
