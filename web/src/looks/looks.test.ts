import { describe, expect, it } from 'vitest'
import { getLookLut, LOOKS, LOOKS_NOTE, registerCube, unregisterCube } from '.'
import { app3 as apply3, clamp, fromOklab, SRGB_TO_WORK as SRGB_TO_REC2020, srgbDecode, srgbEncode, toOklab, WORK_TO_OUT } from '../engine/math'
import type { V3 as Vec3 } from '../engine/math'
import { compressGamut, sampleLattice } from './color'
import { compileLook } from './build'
import { DEFINITIONS } from './definitions'
import { parseCube } from './cube'

const FUJI = 'provia velvia astia classic-chrome pro-neg-std pro-neg-hi eterna acros acros-ye acros-r acros-g mono mono-ye mono-r mono-g sepia classic-neg nostalgic-neg eterna-bleach reala-ace'.split(' ')
const REC2020_TO_SRGB = WORK_TO_OUT.srgb
const lookEncode = (x: number) => clamp((Math.log2(Math.max(x, 1e-9) / 0.18) + 9) / 18, 0, 1)
const look = (id: string, r: number, g = r, b = r): Vec3 => { const l = getLookLut(id)!; return sampleLattice(l.data, l.size, lookEncode(r), lookEncode(g), lookEncode(b), [0, 0, 0]) }
const lum = (v: Vec3) => 0.2627 * srgbDecode(v[0]) + 0.678 * srgbDecode(v[1]) + 0.0593 * srgbDecode(v[2])
const lch = (v: Vec3) => { const [L, a, b] = toOklab(v.map(srgbDecode)); return { L, C: Math.hypot(a, b), h: (Math.atan2(b, a) * 180) / Math.PI } }
const turn = (a: number, b: number) => ((a - b + 540) % 360) - 180

describe('catalogue', () => {
  it('has every Fuji simulation, unique ids and short copy', () => {
    const ids = LOOKS.map((l) => l.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of [...FUJI, 'standard', 'linear']) expect(ids).toContain(id)
    for (const l of LOOKS) { expect(l.description.length).toBeLessThan(75); expect(l.description).not.toMatch(/\.$/) }
    expect(LOOKS_NOTE).toMatch(/interpretations/)
    expect(getLookLut('nope')).toBeNull()
    expect(getLookLut('auto')).toBeNull()
  })
  it('caches', () => expect(getLookLut('velvia')).toBe(getLookLut('velvia')))
})

describe('standard', () => {
  it('puts mid grey, black and sensor white where they belong', () => {
    const g = look('standard', 0.18)
    for (const c of g) expect(c).toBeCloseTo(0.461, 2)
    expect(look('standard', 0.18 / 512)[1]).toBeLessThan(0.012)
    expect(look('standard', 0.18 * 2 ** 3.2)[1]).toBeGreaterThan(0.92)
    expect(look('standard', 60)[1]).toBeGreaterThan(0.985)
  })
})

describe.each(LOOKS.map((l) => l.id))('%s', (id) => {
  const lut = getLookLut(id)!
  it('is finite, in range and flagged mono correctly', () => {
    expect(lut.size).toBe(33); expect(lut.data.length).toBe(33 ** 3 * 3)
    let lo = 9, hi = -9
    for (const v of lut.data) { if (v < lo) lo = v; if (v > hi) hi = v }
    expect(lo).toBeGreaterThanOrEqual(0); expect(hi).toBeLessThanOrEqual(1.00001)
    expect(Number.isFinite(lo + hi)).toBe(true)
    expect(lut.mono).toBe(LOOKS.find((l) => l.id === id)!.mono)
  })
  it('grey ramp rises smoothly with no steps', () => {
    let prev = -1, slope = NaN
    for (let e = -8.5; e <= 7; e += 0.05) {
      const y = srgbEncode(lum(look(id, 0.18 * 2 ** e)))
      expect(y).toBeGreaterThanOrEqual(prev - 1e-5)
      if (prev >= 0) { const s = y - prev; if (!Number.isNaN(slope)) expect(Math.abs(s - slope)).toBeLessThan(0.0055); slope = s }
      prev = y
    }
  })
  it('exposure ramps of saturated colours get brighter, without hue breaks or channel flips', () => {
    // sRGB primaries, secondaries, skin and sky, in Rec.2020
    const srgb: Vec3[] = [[1, 0.01, 0.01], [0.01, 1, 0.01], [0.01, 0.01, 1], [1, 1, 0.01], [0.01, 1, 1], [1, 0.01, 1], [1, 0.45, 0.02], [0.8, 0.45, 0.3], [0.2, 0.4, 0.9]]
    for (const c of srgb) {
      const w = apply3(SRGB_TO_REC2020, c)
      let L = -1, h = NaN, prev: Vec3 | null = null
      for (let e = -5; e <= 3; e += 0.05) {
        const k = 0.4 * 2 ** e, v = look(id, w[0] * k, w[1] * k, w[2] * k), q = lch(v)
        expect(q.L).toBeGreaterThan(L - 2e-3)
        if (prev) for (let i = 0; i < 3; i++) expect(Math.abs(v[i] - prev[i])).toBeLessThan(0.035)
        // tints legitimately turn near-neutral darks and lights; judge hue only where there is colour
        if (q.C > 0.05 && !Number.isNaN(h)) expect(Math.abs(turn(q.h, h))).toBeLessThan(5)
        h = q.C > 0.05 ? q.h : NaN; L = q.L; prev = v
      }
    }
  })
  it('keeps neighbouring hues in order', () => {
    if (lut.mono) return
    let prev = NaN
    for (let h = 0; h <= 360; h += 2) {
      const c = fromOklab([0.62, 0.08 * Math.cos((h * Math.PI) / 180), 0.08 * Math.sin((h * Math.PI) / 180)]), q = lch(look(id, Math.max(c[0], 1e-4), Math.max(c[1], 1e-4), Math.max(c[2], 1e-4)))
      if (q.C > 0.03 && !Number.isNaN(prev)) { const d = turn(q.h, prev); expect(d).toBeGreaterThan(-0.6); expect(d).toBeLessThan(9) }
      prev = q.C > 0.03 ? q.h : NaN
    }
  })
  it('33 points are enough: lattice matches the exact maths', () => {
    const f = compileLook(Object.values(DEFINITIONS).flat().find(([x]) => x === id)![3]), out: Vec3 = [0, 0, 0]
    let worst = 0, sum = 0, n = 0, s = 7
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647
    for (let i = 0; i < 1500; i++) {
      const w = apply3(SRGB_TO_REC2020, [rnd(), rnd(), rnd()]), k = 2 ** (rnd() * 5 - 3)
      f(w[0] * k, w[1] * k, w[2] * k, out)
      const v = look(id, w[0] * k, w[1] * k, w[2] * k), e = Math.max(...v.map((x, j) => Math.abs(x - out[j])))
      worst = Math.max(worst, e); sum += e; n++
    }
    expect(sum / n).toBeLessThan(0.011) // under 3 of 255 levels on deliberately vivid colours
    expect(worst).toBeLessThan(0.075)
  })
})

describe('looks differ', () => {
  it('no two looks are near-duplicates', () => {
    const probes: Vec3[] = [[0.8, 0.5, 0.35], [0.1, 0.25, 0.08], [0.1, 0.2, 0.5], [0.4, 0.05, 0.04], [0.02, 0.02, 0.02], [0.18, 0.18, 0.18], [0.7, 0.7, 0.7], [0.6, 0.5, 0.08]]
    const sig = LOOKS.map((l) => probes.flatMap((p) => look(l.id, ...p)))
    for (let i = 0; i < sig.length; i++) for (let j = 0; j < i; j++) {
      const d = Math.max(...sig[i].map((x, k) => Math.abs(x - sig[j][k])))
      expect(d, `${LOOKS[i].id} vs ${LOOKS[j].id}`).toBeGreaterThan(0.018)
    }
  })
})

describe('gamut compression', () => {
  it('stays in range, keeps hue order of channels and leaves normal colours alone', () => {
    expect(compressGamut([0.4, 0.3, 0.2])).toEqual([0.4, 0.3, 0.2])
    const v = compressGamut([1.4, 0.3, -0.1])
    expect(Math.max(...v)).toBeLessThanOrEqual(1); expect(Math.min(...v)).toBeGreaterThanOrEqual(0)
    expect(v[0]).toBeGreaterThan(v[1]); expect(v[1]).toBeGreaterThan(v[2])
  })
})

describe('.cube', () => {
  const cube3 = (n: number, f: (r: number, g: number, b: number) => number[], head = '', lo = 0, hi = 1) => {
    const rows: string[] = []
    const x = (i: number) => lo + (i / (n - 1)) * (hi - lo)
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) rows.push(f(x(r), x(g), x(b)).map((v) => v.toFixed(6)).join(' '))
    return `${head}\nLUT_3D_SIZE ${n}\n${rows.join('\n')}\n`
  }
  const inSrgb: Vec3[] = [[0.18, 0.18, 0.18], [0.5, 0.25, 0.12], [0.12, 0.15, 0.24], [0.02, 0.02, 0.02], [0.7, 0.6, 0.5]]

  it('identity LUT reproduces Standard', () => {
    const m = registerCube('id', 'Identity.cube', cube3(17, (r, g, b) => [r, g, b], '\uFEFF# made by hand\r\nTITLE "Ident"'))
    expect(m).toMatchObject({ id: 'lut:id', name: 'Identity', group: 'My LUTs', mono: false })
    for (const c of inSrgb) { const a = look('standard', ...c), b = look('lut:id', ...c); for (let i = 0; i < 3; i++) expect(b[i]).toBeCloseTo(a[i], 2) }
    registerCube('lut:id', 'Again', cube3(33, (r, g, b) => [r, g, b]))
    expect(LOOKS.filter((l) => l.id === 'lut:id').map((l) => l.name)).toEqual(['Again'])
    unregisterCube('id')
    expect(getLookLut('lut:id')).toBeNull()
  })
  it('reads axis order, domain, 1D and shaper files', () => {
    registerCube('swap', 'Swap', cube3(2, (r, g, b) => [b, g, r]))
    const c: Vec3 = [0.5, 0.25, 0.12]
    const s = (v: Vec3) => apply3(REC2020_TO_SRGB, [srgbDecode(v[0]), srgbDecode(v[1]), srgbDecode(v[2])])
    const a = s(look('standard', ...c)), b = s(look('lut:swap', ...c))
    expect(b[0]).toBeCloseTo(a[2], 1); expect(b[2]).toBeCloseTo(a[0], 1)
    registerCube('dom', 'Dom', cube3(17, (r, g, b) => [r / 2, g / 2, b / 2], 'DOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 2 2', 0, 2))
    expect(look('lut:dom', 0.18)[1]).toBeCloseTo(0.23, 2)
    registerCube('one', 'One', 'LUT_1D_SIZE 3\n1 1 1\n0.5 0.5 0.5\n0 0 0')
    expect(look('lut:one', 0.18)[1]).toBeCloseTo(1 - 0.461, 2)
    const shaped = parseCube('LUT_1D_SIZE 2\nLUT_3D_SIZE 2\nLUT_1D_INPUT_RANGE 0 1\n0 0 0\n1 1 1\n' + cube3(2, (r, g, b) => [r, g, b]).split('\n').slice(2).join('\n'))
    expect(shaped.size1d).toBe(2); expect(shaped.data3d!.length).toBe(24)
    for (const id of ['swap', 'dom', 'one']) unregisterCube(id)
  })
  it('detects mono LUTs', () => {
    expect(registerCube('bw', 'BW', cube3(17, (r, g, b) => { const y = 0.3 * r + 0.6 * g + 0.1 * b; return [y, y, y] })).mono).toBe(true)
    unregisterCube('bw')
  })
  it.each([
    ['', /doesn’t look like/], ['hello world', /doesn’t look like/], ['LUT_3D_SIZE 2\n0 0 0', /incomplete: 1 of 8/], ['LUT_3D_SIZE 129\n', /up to 65/],
    ['LUT_3D_SIZE 2\n0 0 zero', /line 2/], ['LUT_1D_SIZE 2\n0 0 0\n1 1 1\n1 1 1', /3 rows/], ['LUT_3D_SIZE x', /line 1/], ['DOMAIN_MIN 1 1 1\nLUT_1D_SIZE 2\n0 0 0\n1 1 1', /empty input range/],
  ])('explains a bad file: %j', (t, re) => expect(() => registerCube('bad', 'Bad', t)).toThrow(re))
})
