import { describe, expect, it } from 'vitest'
import { defaultEdit, mergeEdit, type CropRect } from '../types/edits'
import { addSpots, applyAutoTone, applySettings, applyStep, cropTo, fitCrop, freshBase, insidePhoto, matchDeltas, shiftWb, straighten, turnedSize, type Size } from './steps'

const P: Size = { w: 6000, h: 4000 }
const corners = (c: CropRect, p: Size) => {
  const t = (c.angle * Math.PI) / 180
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => { const x = (a * c.w * p.w) / 2, y = (b * c.h * p.h) / 2; return [c.cx * p.w + x * Math.cos(t) + y * Math.sin(t), c.cy * p.h - x * Math.sin(t) + y * Math.cos(t)] })
}
const onPhoto = (c: CropRect, p: Size) => corners(c, p).every(([x, y]) => x >= -0.01 && y >= -0.01 && x <= p.w + 0.01 && y <= p.h + 0.01)

describe('straighten', () => {
  it('crops just enough to hide empty corners, for either direction and shape', () => {
    for (const p of [P, { w: 4000, h: 6000 }]) for (const angle of [-6, -1.2, 0.8, 9]) {
      const c = straighten(defaultEdit(), { angle, confidence: 0.9 }, p).crop!
      expect(c.angle).toBe(angle); expect(onPhoto(c, p)).toBe(true)
      expect((c.w * p.w) / (c.h * p.h)).toBeCloseTo(p.w / p.h)
      expect(onPhoto({ ...c, w: c.w * 1.01, h: c.h * 1.01 }, p)).toBe(false)
    }
  })
  it('leans the other way on a mirrored photo', () => {
    const at = (flipH: boolean, flipV: boolean) => straighten(mergeEdit(defaultEdit(), { orient: { flipH, flipV } }), { angle: 2, confidence: 1 }, P).crop!.angle
    expect([at(false, false), at(true, false), at(false, true), at(true, true)]).toEqual([2, -2, -2, 2])
  })
  it('ignores weak, tiny or implausible measurements and hand-straightened photos', () => {
    const e = defaultEdit()
    expect(straighten(e, { angle: 3, confidence: 0.3 }, P)).toBe(e)
    expect(straighten(e, { angle: 0.1, confidence: 1 }, P)).toBe(e)
    expect(straighten(e, { angle: 30, confidence: 1 }, P)).toBe(e)
    expect(straighten(e, { angle: NaN, confidence: NaN }, P)).toBe(e)
    const h = { ...e, crop: { cx: 0.5, cy: 0.5, w: 0.9, h: 0.9, angle: 1, aspect: null } }
    expect(straighten(h, { angle: 3, confidence: 1 }, P)).toBe(h)
  })
  it('keeps an off-centre crop on the photo', () => {
    const c = insidePhoto({ cx: 0.8, cy: 0.3, w: 0.4, h: 0.6, angle: 5, aspect: null }, P)
    expect(onPhoto(c, P)).toBe(true); expect(c.cx).toBe(0.8)
  })
})

describe('crop', () => {
  it('turns the ratio for upright photos', () => {
    const l = cropTo(defaultEdit(), 0.8, P).crop!, u = cropTo(defaultEdit(), 1.25, { w: 4000, h: 6000 }).crop!
    expect((l.w * 6000) / (l.h * 4000)).toBeCloseTo(1.25); expect(l.h).toBe(1); expect(l.aspect).toBe(1.25)
    expect((u.w * 4000) / (u.h * 6000)).toBeCloseTo(0.8); expect(u.w).toBe(1); expect(u).toMatchObject({ cx: 0.5, cy: 0.5 })
  })
  it('works on top of straightening, existing crops and quarter turns', () => {
    const s = cropTo(straighten(defaultEdit(), { angle: 4, confidence: 1 }, P), 1, P).crop!
    expect(onPhoto(s, P)).toBe(true); expect(s.w * 6000).toBeCloseTo(s.h * 4000); expect(s.angle).toBe(4)
    const e = mergeEdit(defaultEdit(), { crop: { cx: 0.25, cy: 0.5, w: 0.4, h: 1, angle: 0, aspect: null } })
    const c = cropTo(e, 1.5, P).crop!
    expect(c.w).toBeLessThanOrEqual(0.4 + 1e-9); expect(c.cx).toBe(0.25); expect((c.w * 6000) / (c.h * 4000)).toBeCloseTo(2 / 3)
    expect(turnedSize({ width: 6000, height: 4000 }, mergeEdit(defaultEdit(), { orient: { turns: 1 } }))).toEqual({ w: 4000, h: 6000 })
  })
})

describe('tone', () => {
  it('scales auto tone and ignores junk', () => {
    const t = applyAutoTone(defaultEdit(), { exposure: 1, highlights: -40, shadows: NaN, bogus: 5 } as any, 50).basic
    expect(t).toMatchObject({ exposure: 0.5, highlights: -20, shadows: 0 }); expect(t).not.toHaveProperty('bogus')
    expect(applyAutoTone(defaultEdit(), { exposure: 9 }, 100).basic.exposure).toBe(5)
  })
  it('matches to the group median within limits', () => {
    expect(matchDeltas([-3, -2, -1])).toEqual([1, 0, -1])
    expect(matchDeltas([-9, -2, -2, -2])).toEqual([1.5, 0, 0, 0])
    expect(matchDeltas([-2, NaN, -1])).toEqual([0.5, 0, -0.5])
    expect(matchDeltas([-4])).toEqual([0])
  })
})

describe('settings and base', () => {
  it('only listed sections apply', () => {
    const e = applySettings(defaultEdit(), { type: 'settings', sections: ['basic'], edit: { basic: { contrast: 9 }, effects: { fade: 50 } } })
    expect(e.basic.contrast).toBe(9); expect(e.basic.exposure).toBe(0); expect(e.effects.fade).toBe(0)
  })
  it('fresh keeps framing and retouching', () => {
    const e = mergeEdit(defaultEdit(), { basic: { contrast: 50 }, orient: { turns: 1 }, crop: { cx: 0.5, cy: 0.5, w: 0.5, h: 0.5, angle: 0, aspect: null }, heals: [{ id: 'a' }] as any })
    const f = freshBase(e)
    expect(f.basic.contrast).toBe(0); expect(f.crop).toEqual(e.crop); expect(f.heals).toEqual(e.heals); expect(f.orient.turns).toBe(1)
  })
})

describe('blemishes', () => {
  const photo = { width: 6000, height: 4000 }
  const spot = (x: number, y: number, r = 0.004, score = 0.8) => ({ x, y, r, score, minSensitivity: 0, kind: 'skin' as const })
  it('adds automatic heals once, also on a second run', () => {
    const a = addSpots(defaultEdit(), [spot(0.2, 0.2), spot(0.6, 0.5), spot(0.6005, 0.5)], photo)
    expect(a.heals).toHaveLength(2)
    expect(a.heals[0]).toMatchObject({ mode: 'heal', origin: 'auto', source: null, enabled: true, shape: { type: 'spot' } })
    expect(addSpots(a, [spot(0.2, 0.2), spot(0.6, 0.5)], photo)).toBe(a)
  })
  it('respects brushed heals', () => {
    const e = mergeEdit(defaultEdit(), { heals: [{ id: 's', shape: { type: 'stroke', pts: [[0.1, 0.1], [0.5, 0.1]], r: 0.01 } }] as any })
    expect(addSpots(e, [spot(0.3, 0.1)], photo)).toBe(e)
    expect(addSpots(e, [spot(0.3, 0.2)], photo).heals).toHaveLength(2)
  })
})

describe('fitCrop', () => {
  const U: Size = { w: 4000, h: 6000 }, ratio = (c: CropRect, p: Size) => (c.w * p.w) / (c.h * p.h)
  const of = (a: number, p: Size, k = 1): CropRect => { const wide = a > p.w / p.h; return { cx: 0.5, cy: 0.5, w: (wide ? 1 : (p.h * a) / p.w) * k, h: (wide ? p.w / a / p.h : 1) * k, angle: 0, aspect: a } }
  it('leaves a crop alone on photos of the same shape', () => { const c = of(16 / 9, P, 0.7); expect(fitCrop(c, P, { w: 3000, h: 2000 })).toBe(c) })
  it('turns a wide crop with an upright photo and keeps its share', () => {
    const c = fitCrop(of(16 / 9, P, 0.5), P, U); expect(ratio(c, U)).toBeCloseTo(9 / 16); expect(c.aspect).toBeCloseTo(9 / 16); expect(c.h).toBeCloseTo(0.5)
  })
  it('keeps 4:5 as 4:5 everywhere', () => { const c = fitCrop(of(0.8, P), P, U); expect(ratio(c, U)).toBeCloseTo(0.8); expect(onPhoto(c, U)).toBe(true) })
  it('keeps a tilted crop on the photo', () => { const c = fitCrop({ ...of(1, P, 0.8), cx: 0.6, angle: 7 }, P, U); expect(ratio(c, U)).toBeCloseTo(1); expect(onPhoto(c, U)).toBe(true) })
})

describe('settings fitted to each photo', () => {
  const src = mergeEdit(defaultEdit(), { basic: { exposure: 0.5, contrast: 20 }, wb: { mode: 'custom', temp: 6000, tint: 10 }, look: { amount: 80 } })
  const step = (sections: any[], edit = src) => ({ type: 'settings' as const, edit, sections, fit: { ev: -2, wb: { temp: 5000, tint: 4 }, film: 'classic-chrome' } })
  const by = (medianEv: number, temp = 5000, tint = 4) => ({ size: () => ({ width: 1, height: 1 }), preset: () => undefined, analyze: async () => ({ medianEv }) as any, info: async () => ({ asShot: { temp, tint }, autoWb: { temp: 4321, tint: -3 } }) })
  const run = (s: ReturnType<typeof step>, tools: ReturnType<typeof by>, film = 'classic-chrome') => applyStep(defaultEdit(), s, { width: 6000, height: 4000, filmSimulation: film }, tools)

  it('changes nothing for a photo shot the same way', async () => {
    expect(await run(step(['basic', 'wb', 'look']), by(-2))).toEqual({ ...defaultEdit(), basic: src.basic, wb: src.wb, look: src.look })
  })
  it('makes up the difference in brightness, within reason', async () => {
    const at = async (ev: number) => (await run(step(['basic']), by(ev))).basic
    expect((await at(-3)).exposure).toBe(1.5); expect((await at(-1.5)).exposure).toBe(0); expect((await at(-9)).exposure).toBe(2); expect((await at(NaN)).exposure).toBe(0.5)
    expect((await at(-3)).contrast).toBe(20)
  })
  it('shifts white balance from each photo’s own', async () => {
    const { wb } = await run(step(['wb']), by(0, 3000, -6))
    expect(wb).toEqual({ mode: 'custom', temp: 3333, tint: 0 })
    expect(shiftWb({ temp: 50000, tint: 150 }, { temp: 2000, tint: -150 }, { temp: 50000, tint: 150 })).toEqual({ temp: 50000, tint: 150 })
  })
  it('measures automatic white balance again and leaves as shot alone', async () => {
    expect((await run(step(['wb'], mergeEdit(src, { wb: { mode: 'auto' } })), by(0))).wb).toEqual({ mode: 'auto', temp: 4321, tint: -3 })
    expect((await run(step(['wb'], mergeEdit(src, { wb: { mode: 'asShot' } })), by(0, 3000))).wb.mode).toBe('asShot')
  })
  it('names the film simulation only where the photo has another', async () => {
    expect((await run(step(['look']), by(0), 'velvia')).look).toEqual({ id: 'classic-chrome', amount: 80 })
    expect((await run(step(['look']), by(0))).look.id).toBe('auto')
    expect((await run(step(['basic']), by(0), 'velvia')).look.id).toBe('auto')
  })
  it('measures nothing it does not need', async () => {
    const never = () => { throw new Error('asked') }
    expect((await applyStep(defaultEdit(), step(['effects']), undefined, { size: never, preset: never, analyze: never, info: never })).basic.exposure).toBe(0)
  })
})
