/** Thin WebGL2 helpers: programs with cached uniforms, textures, framebuffers. */
import { BRUSH_VERT, FRAG, HEAD } from './shaders'

export type GL = WebGL2RenderingContext
export type UniformValue = number | boolean | ArrayLike<number>
export type Uniforms = Record<string, UniformValue | undefined>
export type Box = [x: number, y: number, w: number, h: number]
/** `key` is free for the owner to note what was last drawn into the texture */
export interface Tex { tex: WebGLTexture; /** TEXTURE_2D or TEXTURE_3D */ kind: number; id: number; w: number; h: number; key?: string }

const VERT = `#version 300 es
void main(){ vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`
export type ProgramName = keyof typeof FRAG

class Program {
  private prog: WebGLProgram
  private uni: Map<string, (v: ArrayLike<number>) => void> | null = null
  private shaders: WebGLShader[]
  constructor(private gl: GL, private name: ProgramName) {
    const prog = (this.prog = gl.createProgram()!)
    this.shaders = ([[gl.VERTEX_SHADER, name === 'BRUSH_FRAG' ? BRUSH_VERT : VERT], [gl.FRAGMENT_SHADER, HEAD + FRAG[name]]] as const).map(([type, src]) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(prog, s); return s })
    gl.linkProgram(prog)
  }
  /** waits for the compiler on first use only, so programs can be requested early */
  private link(): Map<string, (v: ArrayLike<number>) => void> {
    const gl = this.gl, uni = new Map<string, (v: ArrayLike<number>) => void>()
    if (!gl.getProgramParameter(this.prog, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`Shader ${this.name}: ${this.shaders.map((s) => gl.getShaderInfoLog(s)).join('\n') + gl.getProgramInfoLog(this.prog)}`)
    const setters: Record<number, 'uniform1fv' | 'uniform2fv' | 'uniform3fv' | 'uniform4fv' | 'uniform2iv' | 'uniform4iv'> = { [gl.FLOAT]: 'uniform1fv', [gl.FLOAT_VEC2]: 'uniform2fv', [gl.FLOAT_VEC3]: 'uniform3fv', [gl.FLOAT_VEC4]: 'uniform4fv', [gl.INT_VEC2]: 'uniform2iv', [gl.INT_VEC4]: 'uniform4iv' }
    const n = (gl.getProgramParameter(this.prog, gl.ACTIVE_UNIFORMS) as number) ?? 0
    for (let i = 0; i < n; i++) {
      const a = gl.getActiveUniform(this.prog, i), loc = a && gl.getUniformLocation(this.prog, a.name)
      if (!loc) continue
      const set = setters[a.type] ?? 'uniform1iv'
      uni.set(a.name.replace(/\[0\]$/, ''), a.type === gl.FLOAT_MAT3 ? (v) => gl.uniformMatrix3fv(loc, false, v as number[]) : (v) => gl[set](loc, v as number[]))
    }
    for (const s of this.shaders) gl.deleteShader(s)
    return uni
  }
  use(u: Uniforms): void {
    this.uni ??= this.link()
    this.gl.useProgram(this.prog)
    for (const k in u) { const v = u[k]; if (v !== undefined) this.uni.get(k)?.(typeof v === 'object' ? v : [Number(v)]) }
  }
  dispose(): void { this.gl.deleteProgram(this.prog) }
}

/** sized format, format, type */
const FMT = {
  rgba16f: ['RGBA16F', 'RGBA', 'HALF_FLOAT'], rgb16f: ['RGB16F', 'RGB', 'HALF_FLOAT'], rg16f: ['RG16F', 'RG', 'HALF_FLOAT'], r16f: ['R16F', 'RED', 'HALF_FLOAT'],
  rgba32f: ['RGBA32F', 'RGBA', 'FLOAT'], rgba8: ['RGBA8', 'RGBA', 'UNSIGNED_BYTE'], r8: ['R8', 'RED', 'UNSIGNED_BYTE'],
} as const
export type Fmt = keyof typeof FMT
type Blend = 'ZERO' | 'ONE' | 'SRC_COLOR' | 'SRC_ALPHA' | 'ONE_MINUS_SRC_COLOR' | 'ONE_MINUS_SRC_ALPHA' | 'ONE_MINUS_DST_COLOR'
interface PassOptions { level?: number; scissor?: Box; /** source and destination factor, then the same for alpha when it differs */ blend?: [Blend, Blend, Blend?, Blend?] }

export class Gpu {
  readonly maxTexture: number
  /** empty vertex array used by every full-screen pass */
  readonly vao: WebGLVertexArrayObject
  /** transparent black, bound where an optional input is missing (made here: creating it mid-pass would disturb the bindings) */
  private zero: Tex
  readonly zero3d: Tex
  private fbos = new Map<string, { fbo: WebGLFramebuffer; to: Tex[] }>()
  private nextId = 1
  private programs = new Map<ProgramName, Program>()
  constructor(readonly gl: GL) {
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) throw new Error('This graphics driver cannot render to half-float textures, which Ephoto needs')
    this.maxTexture = Math.min(16384, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number)
    this.vao = gl.createVertexArray()!
    gl.bindVertexArray(this.vao)
    gl.disable(gl.DITHER); gl.disable(gl.DEPTH_TEST)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.PACK_ALIGNMENT, 1)
    this.zero = this.tex(1, 1, 'rgba16f', { data: new Uint16Array(4) })
    this.zero3d = this.lut(2, new Float32Array(32))
  }
  prog(name: ProgramName): Program {
    let p = this.programs.get(name)
    if (!p) this.programs.set(name, (p = new Program(this.gl, name)))
    return p
  }
  private create(kind: number, w: number, h: number): Tex { const t = { tex: this.gl.createTexture()!, kind, id: this.nextId++, w, h }; this.bind(t); return t }
  bind(t: Tex, unit = 0): void { const g = this.gl; g.activeTexture(g.TEXTURE0 + unit); g.bindTexture(t.kind, t.tex) }
  /** data for a half-float texture may also be a Float32Array; it fills the first level and the others are averaged from it */
  tex(w: number, h: number, f: Fmt, o: { linear?: boolean; levels?: number; repeat?: boolean; data?: ArrayBufferView } = {}): Tex {
    const g = this.gl, T = g.TEXTURE_2D, t = this.create(T, w, h), [i, e, type] = FMT[f], levels = o.levels ?? 1
    g.texStorage2D(T, levels, g[i], w, h)
    if (o.data) { g.texSubImage2D(T, 0, 0, 0, w, h, g[e], o.data instanceof Float32Array ? g.FLOAT : g[type], o.data); if (levels > 1) g.generateMipmap(T) }
    const lin = o.linear !== false && f !== 'rgba32f', wrap = o.repeat ? g.REPEAT : g.CLAMP_TO_EDGE
    g.texParameteri(T, g.TEXTURE_MIN_FILTER, lin ? (levels > 1 ? g.LINEAR_MIPMAP_LINEAR : g.LINEAR) : g.NEAREST)
    g.texParameteri(T, g.TEXTURE_MAG_FILTER, lin ? g.LINEAR : g.NEAREST)
    g.texParameteri(T, g.TEXTURE_WRAP_S, wrap); g.texParameteri(T, g.TEXTURE_WRAP_T, wrap)
    return t
  }
  /** n x n x n RGBA lattice */
  lut(n: number, data: Float32Array): Tex {
    const g = this.gl, T = g.TEXTURE_3D, t = this.create(T, n, n)
    g.texStorage3D(T, 1, g.RGBA16F, n, n, n); g.texSubImage3D(T, 0, 0, 0, 0, n, n, n, g.RGBA, g.FLOAT, data)
    g.texParameteri(T, g.TEXTURE_MIN_FILTER, g.NEAREST); g.texParameteri(T, g.TEXTURE_MAG_FILTER, g.NEAREST)
    return t
  }
  sub(t: Tex, f: Fmt, y: number, h: number, data: ArrayBufferView): void {
    const g = this.gl
    this.bind(t)
    g.texSubImage2D(g.TEXTURE_2D, 0, 0, y, t.w, h, g[FMT[f][1]], g[FMT[f][2]], data)
  }
  free(t: Tex | null | undefined): void {
    if (!t) return
    for (const [k, f] of this.fbos) if (f.to.includes(t)) { this.gl.deleteFramebuffer(f.fbo); this.fbos.delete(k) }
    this.gl.deleteTexture(t.tex)
  }
  /** draw into these textures next. null = the canvas */
  target(out: Tex | Tex[] | null, level = 0): void {
    const g = this.gl
    if (!out) return g.bindFramebuffer(g.FRAMEBUFFER, null)
    const to = Array.isArray(out) ? out : [out], key = to.map((t) => t.id) + ':' + level, hit = this.fbos.get(key), fbo = hit?.fbo ?? g.createFramebuffer()!
    g.bindFramebuffer(g.FRAMEBUFFER, fbo)
    if (hit) return
    this.fbos.set(key, { fbo, to })
    const slots = to.map((_, i) => g.COLOR_ATTACHMENT0 + i)
    to.forEach((t, i) => g.framebufferTexture2D(g.FRAMEBUFFER, slots[i], g.TEXTURE_2D, t.tex, level))
    g.drawBuffers(slots)
  }
  clear(out: Tex | Tex[] | null, v = 0): void { const g = this.gl; this.target(out); g.clearColor(v, v, v, v); g.clear(g.COLOR_BUFFER_BIT) }
  /** copy a box of `from` into `to` */
  copy(from: Tex, to: Tex, x: number, y: number, [sx, sy, w, h]: Box): void { const g = this.gl; this.target(from); this.bind(to); g.copyTexSubImage2D(g.TEXTURE_2D, 0, x, y, sx, sy, w, h) }
  /** read RGBA back into `data`, whose type decides between bytes and floats */
  read<T extends Uint8Array | Float32Array>(t: Tex, box: Box, data: T): T { const g = this.gl; this.target(t); g.readPixels(...box, g.RGBA, data instanceof Float32Array ? g.FLOAT : g.UNSIGNED_BYTE, data); return data }
  /** full-screen pass into `box` */
  pass(name: ProgramName, out: Tex | Tex[] | null, box: Box, inputs: Record<string, Tex | null>, u: Uniforms, { level, scissor, blend }: PassOptions = {}): void {
    const g = this.gl, all = { ...u }
    this.target(out, level)
    g.viewport(...box)
    Object.entries(inputs).forEach(([k, t], unit) => { this.bind(t ?? this.zero, unit); all[k] = unit })
    this.prog(name).use(all)
    if (blend) { const [s, d, sa = s, da = d] = blend; g.enable(g.BLEND); g.blendEquation(g.FUNC_ADD); g.blendFuncSeparate(g[s], g[d], g[sa], g[da]) }
    if (scissor) { g.enable(g.SCISSOR_TEST); g.scissor(...scissor) }
    g.drawArrays(g.TRIANGLES, 0, 3)
    g.disable(g.SCISSOR_TEST); g.disable(g.BLEND)
  }
  dispose(): void {
    const g = this.gl
    this.free(this.zero); this.free(this.zero3d)
    for (const f of this.fbos.values()) g.deleteFramebuffer(f.fbo)
    for (const p of this.programs.values()) p.dispose()
    g.deleteVertexArray(this.vao)
  }
}
