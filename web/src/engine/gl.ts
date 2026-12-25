/** Thin WebGL2 helpers: programs with cached uniforms, textures, framebuffers. */
export type GL = WebGL2RenderingContext
export type UniformValue = number | boolean | ArrayLike<number>

export interface Tex { tex: WebGLTexture; w: number; h: number; bytes: number }

const VERT = `#version 300 es
void main(){ vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }`

export class Program {
  private prog: WebGLProgram
  private uni: Map<string, { loc: WebGLUniformLocation; type: number; size: number }> | null = null
  private shaders: WebGLShader[] = []
  constructor(private gl: GL, readonly name: string, frag: string, vert = VERT) {
    const mk = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); this.shaders.push(s); return s }
    this.prog = gl.createProgram()!
    gl.attachShader(this.prog, mk(gl.VERTEX_SHADER, vert)); gl.attachShader(this.prog, mk(gl.FRAGMENT_SHADER, frag))
    gl.linkProgram(this.prog)
  }
  use(u: Record<string, UniformValue | undefined>): void {
    const gl = this.gl
    if (!this.uni) {
      if (!gl.getProgramParameter(this.prog, gl.LINK_STATUS) && !gl.isContextLost()) {
        const log = this.shaders.map((s) => gl.getShaderInfoLog(s)).join('\n') + gl.getProgramInfoLog(this.prog)
        throw new Error(`Shader ${this.name}: ${log}`)
      }
      this.uni = new Map()
      const n = (gl.getProgramParameter(this.prog, gl.ACTIVE_UNIFORMS) as number) ?? 0
      for (let i = 0; i < n; i++) {
        const a = gl.getActiveUniform(this.prog, i)
        if (!a) continue
        const loc = gl.getUniformLocation(this.prog, a.name)
        if (loc) this.uni.set(a.name.replace(/\[0\]$/, ''), { loc, type: a.type, size: a.size })
      }
      for (const s of this.shaders) gl.deleteShader(s)
    }
    gl.useProgram(this.prog)
    for (const k in u) {
      const a = this.uni.get(k), v = u[k]
      if (!a || v === undefined) continue
      const arr = typeof v === 'number' ? [v] : typeof v === 'boolean' ? [v ? 1 : 0] : (v as unknown as number[])
      switch (a.type) {
        case gl.FLOAT: gl.uniform1fv(a.loc, arr); break
        case gl.FLOAT_VEC2: gl.uniform2fv(a.loc, arr); break
        case gl.FLOAT_VEC3: gl.uniform3fv(a.loc, arr); break
        case gl.FLOAT_VEC4: gl.uniform4fv(a.loc, arr); break
        case gl.FLOAT_MAT3: gl.uniformMatrix3fv(a.loc, false, arr); break
        case gl.INT_VEC2: gl.uniform2iv(a.loc, arr); break
        case gl.INT_VEC4: gl.uniform4iv(a.loc, arr); break
        default: gl.uniform1iv(a.loc, arr)
      }
    }
  }
  dispose(): void { this.gl.deleteProgram(this.prog) }
}

export type Fmt = 'rgba16f' | 'rg16f' | 'r16f' | 'rgba32f' | 'rgba8' | 'r8' | 'rgb16f'

export class Gpu {
  bytes = 0; peak = 0; passes = 0
  readonly maxTexture: number
  private fbos = new Map<string, WebGLFramebuffer>()
  private ids = new WeakMap<WebGLTexture, number>()
  private nextId = 1
  private programs = new Map<string, Program>()
  private vao: WebGLVertexArrayObject
  private zeroTex: Tex
  constructor(readonly gl: GL) {
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) throw new Error('This graphics driver cannot render to half-float textures, which Ephoto needs')
    gl.getExtension('OES_texture_float_linear')
    this.maxTexture = Math.min(16384, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number)
    this.vao = gl.createVertexArray()!
    gl.bindVertexArray(this.vao)
    gl.disable(gl.DITHER); gl.disable(gl.DEPTH_TEST)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.PACK_ALIGNMENT, 1)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    // 1x1 transparent black, bound where an optional input is missing (made here: creating it mid-pass would disturb the bindings)
    this.zeroTex = this.tex(1, 1, 'rgba16f', { data: new Uint16Array(4) })
  }
  prog(name: string, frag: () => string, vert?: string): Program {
    let p = this.programs.get(name)
    if (!p) this.programs.set(name, (p = new Program(this.gl, name, frag(), vert)))
    return p
  }
  fmt(f: Fmt): [number, number, number, number] {
    const g = this.gl
    switch (f) {
      case 'rgba16f': return [g.RGBA16F, g.RGBA, g.HALF_FLOAT, 8]
      case 'rgb16f': return [g.RGB16F, g.RGB, g.HALF_FLOAT, 6]
      case 'rg16f': return [g.RG16F, g.RG, g.HALF_FLOAT, 4]
      case 'r16f': return [g.R16F, g.RED, g.HALF_FLOAT, 2]
      case 'rgba32f': return [g.RGBA32F, g.RGBA, g.FLOAT, 16]
      case 'r8': return [g.R8, g.RED, g.UNSIGNED_BYTE, 1]
      default: return [g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, 4]
    }
  }
  tex(w: number, h: number, f: Fmt, o: { linear?: boolean; levels?: number; repeat?: boolean; data?: ArrayBufferView | null } = {}): Tex {
    const g = this.gl, tex = g.createTexture()!, [i, e, t, b] = this.fmt(f), levels = o.levels ?? 1
    g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, tex)
    g.texStorage2D(g.TEXTURE_2D, levels, i, w, h)
    if (o.data) g.texSubImage2D(g.TEXTURE_2D, 0, 0, 0, w, h, e, t, o.data)
    const lin = o.linear !== false && f !== 'rgba32f'
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, lin ? (levels > 1 ? g.LINEAR_MIPMAP_LINEAR : g.LINEAR) : g.NEAREST)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, lin ? g.LINEAR : g.NEAREST)
    const wrap = o.repeat ? g.REPEAT : g.CLAMP_TO_EDGE
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, wrap); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, wrap)
    const bytes = w * h * (b === 6 ? 8 : b) * (levels > 1 ? 4 / 3 : 1)
    this.bytes += bytes; this.peak = Math.max(this.peak, this.bytes)
    this.ids.set(tex, this.nextId++)
    return { tex, w, h, bytes }
  }
  sub(t: Tex, f: Fmt, x: number, y: number, w: number, h: number, data: ArrayBufferView): void {
    const g = this.gl, [, e, ty] = this.fmt(f)
    g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, t.tex)
    g.texSubImage2D(g.TEXTURE_2D, 0, x, y, w, h, e, ty, data)
  }
  free(t: Tex | null | undefined): void {
    if (!t) return
    const id = this.ids.get(t.tex)
    for (const [k, f] of this.fbos) if (k.split('|').some((p) => p.split('.')[0] === String(id))) { this.gl.deleteFramebuffer(f); this.fbos.delete(k) }
    this.gl.deleteTexture(t.tex)
    this.bytes -= t.bytes
  }
  target(ts: Tex[], level = 0): void {
    const g = this.gl, key = ts.map((t) => `${this.ids.get(t.tex)}.${level}`).join('|')
    let f = this.fbos.get(key)
    if (!f) {
      f = g.createFramebuffer()!
      this.fbos.set(key, f)
      g.bindFramebuffer(g.FRAMEBUFFER, f)
      ts.forEach((t, i) => g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0 + i, g.TEXTURE_2D, t.tex, level))
      g.drawBuffers(ts.map((_, i) => g.COLOR_ATTACHMENT0 + i))
    } else g.bindFramebuffer(g.FRAMEBUFFER, f)
  }
  /** full-screen pass. out null = the canvas */
  pass(p: Program, out: Tex | Tex[] | null, vp: [number, number, number, number], inputs: Record<string, Tex | WebGLTexture | null>, u: Record<string, UniformValue | undefined>, o: { level?: number; target3d?: Record<string, WebGLTexture>; scissor?: [number, number, number, number]; blend?: boolean } = {}): void {
    const g = this.gl
    if (out) this.target(Array.isArray(out) ? out : [out], o.level ?? 0)
    else g.bindFramebuffer(g.FRAMEBUFFER, null)
    g.viewport(...vp)
    const all: Record<string, UniformValue | undefined> = { ...u }
    let unit = 0
    for (const k in inputs) {
      const t = inputs[k] ?? this.zeroTex
      g.activeTexture(g.TEXTURE0 + unit); g.bindTexture(g.TEXTURE_2D, 'tex' in t ? (t as Tex).tex : (t as WebGLTexture)); all[k] = unit++
    }
    if (o.target3d) for (const k in o.target3d) { g.activeTexture(g.TEXTURE0 + unit); g.bindTexture(g.TEXTURE_3D, o.target3d[k]); all[k] = unit++ }
    p.use(all)
    if (!o.blend) g.disable(g.BLEND)
    if (o.scissor) { g.enable(g.SCISSOR_TEST); g.scissor(...o.scissor) }
    g.drawArrays(g.TRIANGLES, 0, 3)
    if (o.scissor) g.disable(g.SCISSOR_TEST)
    this.passes++
  }
  /** empty vertex array used by every full-screen pass */
  restoreVao(): void { this.gl.bindVertexArray(this.vao) }
  dispose(): void {
    const g = this.gl
    for (const f of this.fbos.values()) g.deleteFramebuffer(f)
    this.fbos.clear()
    for (const p of this.programs.values()) p.dispose()
    this.programs.clear()
    this.free(this.zeroTex)
    g.deleteVertexArray(this.vao)
  }
}
