import { describe, expect, it } from 'vitest'
import type { DeepPartial, EditParams } from '../types/edits'
import { normalizeEdit } from '../types/edits'
import { exportSize } from './engine'
import { Geometry, viewFrame, viewOrigin } from './geometry'

const K = Array.from({ length: 11 }, (_, i) => i / 10), LENS = { name: 'test', knots: K, distortion: K.map((r) => 0.97 + 0.03 * r * r), caRed: K.map((r) => 1 + 0.0004 * r), caBlue: K.map((r) => 1 - 0.0005 * r), vignetting: K.map((r) => 1 + 0.8 * r * r) }
const geo = (e: DeepPartial<EditParams>, ignore = false) => new Geometry(6240, 4160, normalizeEdit(e), LENS, ignore)

const cases: Record<string, DeepPartial<EditParams>> = {
  plain: {}, 'no profile': { lens: { profile: false } }, 'manual barrel': { lens: { manualDistortion: 100 } }, 'manual pincushion': { lens: { manualDistortion: -100, distortion: 200 } },
  perspective: { transform: { vertical: 60, horizontal: -45, rotate: 7, scale: 90, aspect: 30, offsetX: 12, offsetY: -20 } },
  'extreme perspective': { transform: { vertical: -100, horizontal: 100 } },
  'turn 1': { orient: { turns: 1 } }, 'turn 3 flip': { orient: { turns: 3, flipH: true } }, 'turn 2 both flips': { orient: { turns: 2, flipH: true, flipV: true } },
  crop: { crop: { cx: 0.42, cy: 0.6, w: 0.4, h: 0.5, angle: 0, aspect: null } },
  everything: { lens: { manualDistortion: 30 }, transform: { vertical: 35, horizontal: 20, rotate: -4, scale: 115 }, orient: { turns: 1, flipV: true }, crop: { cx: 0.55, cy: 0.45, w: 0.6, h: 0.5, angle: -11, aspect: null } },
}
describe('geometry', () => {
  for (const [name, e] of Object.entries(cases)) it(`round trips: ${name}`, () => {
    const g = geo(e)
    let n = 0
    for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) {
      const x = (i / 10) * g.outW, y = (j / 10) * g.outH, s = g.outToSource(x, y)
      if (!s || Math.max(...s.map((q) => Math.abs(q - 0.5))) > 0.6) continue
      const b = g.sourceToOut(...s)!
      expect(Math.hypot(b[0] - x, b[1] - y)).toBeLessThan(0.02); n++
    }
    expect(n).toBeGreaterThan(40)
  })
  it('the shader matrix agrees with the CPU mapping', () => {
    const g = geo(cases.everything), f = { w: 500, h: 400, ox: 0, oy: 0, s: 0.37, x0: 120, y0: 60 }, m = g.frameMatrix(f), r = g.fromOut
    for (const [px, py] of [[0, 0], [250.5, 13.5], [499, 399]]) {
      const w = m[2] * px + m[5] * py + m[8], a = [(m[0] * px + m[3] * py + m[6]) / w, (m[1] * px + m[4] * py + m[7]) / w]
      const x = (px + f.x0) / f.s, y = (py + f.y0) / f.s, q = r[6] * x + r[7] * y + r[8], b = [(r[0] * x + r[1] * y + r[2]) / q, (r[3] * x + r[4] * y + r[5]) / q]
      expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThan(1e-5)
    }
  })
  it('turns and flips put the source corner where the viewer expects it', () => {
    const at = (orient: DeepPartial<EditParams>['orient']) => { const g = geo({ lens: { profile: false }, orient }), [x, y] = g.sourceToOut(0, 0)!; return [Math.round(x / g.outW), Math.round(y / g.outH)] }
    expect(at({})).toEqual([0, 0]); expect(at({ turns: 1 })).toEqual([1, 0]); expect(at({ turns: 2 })).toEqual([1, 1]); expect(at({ turns: 3 })).toEqual([0, 1])
    expect(at({ flipH: true })).toEqual([1, 0]); expect(at({ turns: 1, flipH: true })).toEqual([0, 0])
  })
  it('sizes: turns swap, crop scales, ignoreCrop restores', () => {
    expect(geo({}).size()).toEqual({ width: 6240, height: 4160 }); expect(geo({ orient: { turns: 1 } }).size()).toEqual({ width: 4160, height: 6240 })
    expect(geo(cases.crop).size()).toEqual({ width: 2496, height: 2080 }); expect(geo(cases.crop, true).size()).toEqual({ width: 6240, height: 4160 })
  })
  it('100 % views sit on whole pixels and frames stay on the canvas', () => {
    const g = geo({ lens: { profile: false } }), v = { width: 901, height: 601, zoom: 1, cx: 0.3337, cy: 0.5011 }, o = viewOrigin(g, v)
    expect(o.every(Number.isInteger)).toBe(true)
    expect(viewFrame(g, v)).toMatchObject({ w: 901, h: 601, ox: 0, oy: 0 })
    expect(viewFrame(g, { ...v, zoom: 0.1, cx: 0.5, cy: 0.5 })).toMatchObject({ w: expect.any(Number) }); expect(viewFrame(g, { ...v, cx: 5 })).toBeNull()
  })
  it('survives nonsense', () => { for (const x of [NaN, Infinity, -1e9]) { const g = geo({ transform: { vertical: x, scale: x, rotate: x }, crop: { cx: x, cy: 0, w: x, h: 0, angle: x, aspect: null } }); expect([...g.toOut, g.outW, g.outH].every(Number.isFinite)).toBe(true) } })
})
describe('exportSize', () => {
  const r = (mode: string, value: number, x = {}) => exportSize(6000, 4000, { mode, value, noUpscale: true, ...x } as never)
  it('follows every resize mode', () => {
    expect(r('none', 0)).toEqual({ width: 6000, height: 4000 }); expect(r('longEdge', 2048)).toEqual({ width: 2048, height: 1365 }); expect(r('shortEdge', 1000)).toEqual({ width: 1500, height: 1000 })
    expect(r('megapixels', 6)).toEqual({ width: 3000, height: 2000 }); expect(r('fit', 1920, { value2: 1080 })).toEqual({ width: 1620, height: 1080 })
    expect(r('longEdge', 9000)).toEqual({ width: 6000, height: 4000 }); expect(r('longEdge', 9000, { noUpscale: false })).toEqual({ width: 9000, height: 6000 })
  })
})
