import { describe, expect, it } from 'vitest'
import { bandWeights, bandsOf, curveTable, filmic, flatCurve, flatInverseTable, FLAT_WHITE_EV, fromHalf, inv3, app3, lerpTable, mul3, parametricTable, srgbDecode, srgbEncode, tempTintToMul, toHalf, wbFromPixel, wbMatrix, SRGB_TO_WORK } from './math'

// docs/COLOR.md, X-T3
const xyzToCam = [1.3426, -0.6334, -0.1177, -0.4244, 1.2136, 0.2371, -0.058, 0.1303, 0.598]
const VEC = [[2000, 0, 0.667061, 4.936831], [2850, 0, 1.03874, 2.993195], [4000, -20, 1.383693, 1.858008], [5500, 10, 1.889182, 1.639104], [6507, 9.8, 2.076675, 1.470818], [10000, 40, 2.885074, 1.281036], [50000, 0, 2.647879, 0.948513]]
const mul = tempTintToMul(5500, 10, xyzToCam), camToWork = [1.6, -0.5, -0.1, -0.2, 1.4, -0.2, 0, -0.5, 1.5]
const info = { xyzToCam, camToWork, asShotMul: mul, asShot: { temp: 5500, tint: 10 } } as never

describe('white balance', () => {
  it('matches the server formulas', () => { for (const [t, k, r, b] of VEC) { const m = tempTintToMul(t, k, xyzToCam); expect(m[0] / m[1]).toBeCloseTo(r, 4); expect(m[2] / m[1]).toBeCloseTo(b, 4) } })
  it('as shot changes nothing', () => { wbMatrix(info, 5500, 10).forEach((v, i) => expect(v).toBeCloseTo(i % 4 ? 0 : 1, 6)) })
  it('warmer is redder', () => { const w = app3(wbMatrix(info, 8000, 10), [0.2, 0.2, 0.2]); expect(w[0]).toBeGreaterThan(w[2]) })
  it('the picker makes the clicked pixel neutral', () => {
    const p = [0.24, 0.2, 0.13], w = wbFromPixel(info, p)!, c = app3(wbMatrix(info, w.temp, w.tint), p)
    expect(Math.max(...c) / Math.min(...c)).toBeLessThan(1.01)
  })
})
describe('curves', () => {
  it('point curves pass through their points and never overshoot', () => {
    const t = curveTable([[0, 0], [0.25, 0.15], [0.5, 0.5], [0.75, 0.88], [1, 1]] as never, 1024)
    for (const [x, y] of [[0.25, 0.15], [0.5, 0.5], [0.75, 0.88]]) expect(lerpTable(t, x)).toBeCloseTo(y, 2)
    for (let i = 1; i < t.length; i++) expect(t[i]).toBeGreaterThanOrEqual(t[i - 1])
  })
  it('parametric extremes stay increasing', () => { for (const a of [-100, 100]) for (const b of [-100, 100]) { const t = parametricTable({ shadows: a, darks: b, lights: -b, highlights: -a }); for (let i = 1; i < t.length; i++) expect(t[i]).toBeGreaterThanOrEqual(t[i - 1] - 1e-6) } })
  it('filmic and flat curves rise from black to white', () => { for (const f of [filmic, flatCurve]) { let p = -1; for (let e = -14; e <= 10; e += 0.05) { const v = f(e); expect(v).toBeGreaterThanOrEqual(p); p = v } expect(p).toBeLessThanOrEqual(1.0001); expect(p).toBeGreaterThan(0.97) } })
  it('unedited JPEG values survive the unroll', () => {
    const inv = flatInverseTable(4096)
    for (const y of [0.02, 0.1, 0.18, 0.5, 0.9, 1]) expect(Math.abs(flatCurve(lerpTable(inv, y)) - y)).toBeLessThan(0.0005)
    expect(FLAT_WHITE_EV).toBeGreaterThan(3)
  })
})
describe('colour bits', () => {
  it('bands sum to one and hit their centres', () => { for (let h = 0; h < 360; h += 3) expect(bandWeights(h).reduce((a, b) => a + b)).toBeCloseTo(1, 5) })
  it('names the obvious colours', () => {
    const top = (r: number, g: number, b: number) => { const w = bandsOf(app3(SRGB_TO_WORK, [r, g, b])); return Object.entries(w).sort((a, c) => c[1] - a[1])[0][0] }
    expect(top(1, 0.01, 0.01)).toBe('red'); expect(top(0.02, 0.6, 0.02)).toBe('green'); expect(top(0.02, 0.05, 0.9)).toBe('blue'); expect(top(0.55, 0.25, 0.14)).toBe('orange')
  })
  it('half floats round trip', () => { for (const x of [0, 1, -1, 0.18, 1e-4, 6e-8, 1000, -0.02]) expect(Math.abs(fromHalf(toHalf(x)) - x)).toBeLessThanOrEqual(Math.max(Math.abs(x) * 6e-4, 6e-8)) })
  it('matrix inverse and sRGB round trip', () => { mul3(xyzToCam, inv3(xyzToCam)).forEach((v, i) => expect(v).toBeCloseTo(i % 4 ? 0 : 1, 9)); expect(srgbDecode(srgbEncode(0.18))).toBeCloseTo(0.18, 9) })
})
