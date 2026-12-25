/** Mask weights: brush rasters in source space (incremental), then one weight texture per mask at view resolution. */
import type { BrushStroke, Mask, MaskComponent } from '../types/edits'
import type { AiMask } from '../types/models'
import type { Box, Gpu, Tex, Uniforms } from './gl'
import { clamp, num, toOklab } from './math'
import { aiMaskKey } from './types'

const BRUSH_LONG = 2048

/** enough of a stroke to notice that it changed. `head` stays the same while a stroke is being drawn */
interface Mark { head: string; n: number; end: string }
const mark = ({ pts: p, ...s }: BrushStroke): Mark => { const n = p.length; return { head: [s.r, s.feather, s.flow, !!s.erase, p[0], p[1]].join(), n, end: [p[n - 3], p[n - 2], p[(n >> 1) - ((n >> 1) % 3)]].join() } }
const same = (a: Mark, b: Mark | undefined) => a.head === b?.head && a.n === b.n && a.end === b.end
const usable = (s: BrushStroke[] | undefined) => (s ?? []).filter((x) => x && Array.isArray(x.pts) && x.pts.length >= 3)

/**
 * One brush component. Finished strokes live in `acc`; the newest stroke stays separate in `live` where its segments are
 * max-blended, so a stroke has even density and adding points only draws the new segments.
 */
class Brush {
  acc: Tex; live: Tex; erase = false
  private done: Mark[] = []
  private cur: Mark | null = null
  private drawn = 0
  /** last point already drawn of the live stroke, to notice rewrites */
  private tail: [number, number] = [NaN, NaN]
  constructor(private gpu: Gpu, private inst: { vao: WebGLVertexArrayObject; buf: WebGLBuffer }, readonly w: number, readonly h: number) {
    this.acc = gpu.tex(w, h, 'r16f'); this.live = gpu.tex(w, h, 'r16f'); gpu.clear(this.acc); this.restart()
  }
  /** forget the live stroke */
  private restart(): void { this.gpu.clear(this.live); this.cur = null; this.drawn = 0 }
  update(list: BrushStroke[]): void {
    const marks = list.map(mark), n = list.length
    if (!this.done.every((d, i) => same(d, marks[i]))) { this.gpu.clear(this.acc); this.restart(); this.done = [] }
    for (let i = this.done.length; i < n; i++) {
      const s = list[i], g = marks[i], p = s.pts, at = (this.drawn - 1) * 3
      if (this.cur && !(this.cur.head === g.head && g.n >= this.cur.n && p[at] === this.tail[0] && p[at + 1] === this.tail[1])) this.restart()
      this.cur = g; this.erase = !!s.erase
      const pts = Math.floor(p.length / 3)
      if (this.drawn < pts) { this.segments(s, Math.max(0, this.drawn - 1), pts); this.drawn = pts; this.tail = [p[(pts - 1) * 3], p[(pts - 1) * 3 + 1]] }
      if (i < n - 1) this.commit(g)
    }
    if (n === this.done.length && this.cur) this.restart() // newest stroke was removed: done covers everything
  }
  private commit(m: Mark): void {
    this.gpu.pass('BLIT', this.acc, [0, 0, this.w, this.h], { uTex: this.live }, {}, { blend: this.erase ? ['ZERO', 'ONE_MINUS_SRC_COLOR'] : ['ONE_MINUS_DST_COLOR', 'ONE'] })
    this.done.push(m); this.restart()
  }
  private segments(s: BrushStroke, from: number, to: number): void {
    const g = this.gpu.gl, long = Math.max(this.w, this.h), n = Math.max(1, to - from - 1), d = new Float32Array(n * 6), at = (i: number) => { const p = s.pts, j = Math.min(i, to - 1) * 3; return [num(p[j]) * this.w, num(p[j + 1]) * this.h, clamp(num(p[j + 2], 1), 0, 1)] }
    for (let i = 0; i < n; i++) { d.set(at(from + i), i * 6); d.set(at(from + i + 1), i * 6 + 3) }
    this.gpu.target(this.live); g.viewport(0, 0, this.w, this.h)
    g.bindVertexArray(this.inst.vao); g.bindBuffer(g.ARRAY_BUFFER, this.inst.buf); g.bufferData(g.ARRAY_BUFFER, d, g.STREAM_DRAW)
    g.enable(g.BLEND); g.blendEquation(g.MAX); g.blendFunc(g.ONE, g.ONE)
    this.gpu.prog('BRUSH_FRAG').use({ uSize: [this.w, this.h], uR: Math.max(0.5, num(s.r) * long), uFeather: clamp(num(s.feather), 0, 1), uFlow: clamp(num(s.flow, 1), 0, 1) })
    g.drawArraysInstanced(g.TRIANGLE_STRIP, 0, 4, n)
    g.disable(g.BLEND); g.bindVertexArray(this.gpu.vao)
  }
  dispose(): void { this.gpu.free(this.acc); this.gpu.free(this.live) }
}

/** shared by all views of a photo */
export class MaskStore {
  private ai = new Map<string, { t: Tex; rev: number }>()
  private brushes = new Map<string, Brush>()
  private inst: { vao: WebGLVertexArrayObject; buf: WebGLBuffer }
  private aiRev = 1
  constructor(private gpu: Gpu, private W: number, private H: number) {
    const g = gpu.gl, vao = g.createVertexArray()!, buf = g.createBuffer()!
    g.bindVertexArray(vao); g.bindBuffer(g.ARRAY_BUFFER, buf)
    for (const i of [0, 1]) { g.enableVertexAttribArray(i); g.vertexAttribPointer(i, 3, g.FLOAT, false, 24, i * 12); g.vertexAttribDivisor(i, 1) }
    g.bindVertexArray(gpu.vao)
    this.inst = { vao, buf }
  }
  setAi(key: string, m: AiMask): void { this.gpu.free(this.ai.get(key)?.t); this.ai.set(key, { t: this.gpu.tex(m.width, m.height, 'r8', { data: m.data }), rev: this.aiRev++ }) }
  hasAi(key: string): boolean { return this.ai.has(key) }

  /** everything the weights depend on, so callers can tell when to draw them again */
  describe(m: Mask): string {
    return m.components.map((c) => {
      const s = c.shape, k = s.type === 'ai' ? aiMaskKey(s.kind, s.point) : ''
      return `${c.op}${c.invert ? '!' : ''}` + (s.type === 'brush' ? c.id + JSON.stringify(usable(s.strokes).map(mark)) : s.type === 'ai' ? `${k}:${this.ai.get(k)?.rev ?? 0}` : JSON.stringify(s))
    }).join('|') + (m.invert ? '~' : '')
  }
  private brush(id: string, strokes: BrushStroke[]): Brush {
    const k = Math.min(1, BRUSH_LONG / Math.max(this.W, this.H)), b = this.brushes.get(id) ?? new Brush(this.gpu, this.inst, Math.max(1, Math.round(this.W * k)), Math.max(1, Math.round(this.H * k)))
    // most recent last; keep rasters for recently used masks only
    this.brushes.delete(id); this.brushes.set(id, b)
    if (this.brushes.size > 12) { const [old, x] = this.brushes.entries().next().value!; x.dispose(); this.brushes.delete(old) }
    b.update(usable(strokes))
    return b
  }
  /** draw one mask's combined weight into `out` (r16f) */
  draw(m: Mask, out: Tex, box: Box, pix: Tex, tab: Tex, lens: Uniforms, baseEv: number): void {
    const k = Math.max(this.W, this.H)
    this.gpu.clear(out, m.components[0].op === 'add' ? 0 : 1)
    for (const c of m.components) {
      const u = this.shape(c, baseEv)
      if (u) this.gpu.pass('MASK_SHAPE', out, box, { uPix: pix, uTab: tab, uA: u.a ?? null, uB: u.b ?? null }, { ...lens, uInvert: c.invert, uLong: [this.W / k, this.H / k], uBaseEv: baseEv, ...u.u },
        { blend: c.op === 'subtract' ? ['ZERO', 'ONE_MINUS_SRC_COLOR'] : c.op === 'intersect' ? ['ZERO', 'SRC_COLOR'] : ['ONE_MINUS_DST_COLOR', 'ONE'] })
    }
  }
  private shape(c: MaskComponent, baseEv: number): { a?: Tex; b?: Tex; u: Uniforms } | null {
    const s = c.shape
    switch (s.type) {
      case 'brush': { const b = this.brush(c.id, s.strokes); return { a: b.acc, b: b.live, u: { uKind: 0, uErase: b.erase } } }
      case 'linear': return { u: { uKind: 1, uP: [num(s.x0), num(s.y0), num(s.x1), num(s.y1)] } }
      case 'radial': { const a = num(s.angle) * Math.PI / 180; return { u: { uKind: 2, uP: [num(s.cx), num(s.cy), Math.max(1e-5, num(s.rx)), Math.max(1e-5, num(s.ry))], uQ: [Math.cos(a), Math.sin(a), clamp(num(s.feather), 0, 1), 0] } } }
      case 'luminance': return { u: { uKind: 3, uP: [num(s.lo), num(s.hi, 1), clamp(num(s.feather), 0, 1), 0] } }
      case 'color': {
        const list = (s.samples ?? []).filter((x) => Array.isArray(x) && x.every(Number.isFinite)).slice(0, 8)
        if (!list.length) return { u: { uKind: 4, uCount: 0, uP: [0, 0, 0, 0] } }
        const e = 2 ** (baseEv / 3), v = new Float32Array(24)
        list.forEach((x, i) => v.set(toOklab(x).map((q) => q * e), i * 3))
        return { u: { uKind: 4, uCount: list.length, uSamples: v, uP: [clamp(num(s.tolerance), 0, 1), 0, 0, 0] } }
      }
      default: { const a = this.ai.get(aiMaskKey(s.kind, s.point)); return a ? { a: a.t, u: { uKind: 5 } } : null /* still loading: leave the mask as it is */ }
    }
  }
  dispose(): void {
    for (const a of this.ai.values()) this.gpu.free(a.t)
    for (const b of this.brushes.values()) b.dispose()
    this.gpu.gl.deleteVertexArray(this.inst.vao); this.gpu.gl.deleteBuffer(this.inst.buf)
  }
}
