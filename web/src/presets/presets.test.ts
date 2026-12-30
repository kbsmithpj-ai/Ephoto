import { describe, expect, it } from 'vitest'
import { applyPreset, BUILTIN_PRESETS, curveAt, PRESET_GROUPS } from '.'
import { LOOKS } from '../looks'
import { defaultEdit, mergeEdit, type DeepPartial, type EditParams } from '../types/edits'
import type { Preset } from '../types/models'

const P = (edit: DeepPartial<EditParams>): Preset => ({ id: 'x', name: 'x', group: 'x', builtin: false, edit })

describe('built-in presets', () => {
  it('are plentiful, unique, grouped and described', () => {
    expect(BUILTIN_PRESETS.length).toBeGreaterThanOrEqual(40)
    expect(new Set(BUILTIN_PRESETS.map((p) => p.id)).size).toBe(BUILTIN_PRESETS.length)
    expect(new Set(BUILTIN_PRESETS.map((p) => p.name)).size).toBe(BUILTIN_PRESETS.length)
    expect(new Set(BUILTIN_PRESETS.map((p) => JSON.stringify(p.edit))).size).toBe(BUILTIN_PRESETS.length)
    for (const p of BUILTIN_PRESETS) { expect(PRESET_GROUPS).toContain(p.group); expect(p.description!.length).toBeLessThan(60) }
  })
  it('only use known fields and looks, and never touch geometry or retouching', () => {
    const base = defaultEdit() as any
    const check = (a: any, b: any, path: string) => { for (const k of Object.keys(b)) { expect(a, `${path}.${k}`).toHaveProperty(k); if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) check(a[k], b[k], `${path}.${k}`) } }
    const ids = LOOKS.map((l) => l.id)
    for (const p of BUILTIN_PRESETS) {
      check(base, p.edit, p.id)
      if (p.edit.look) expect(ids).toContain(p.edit.look.id)
      for (const k of ['crop', 'heals', 'masks', 'orient', 'transform', 'lens']) expect(p.edit).not.toHaveProperty(k)
    }
  })
  it('curves run left to right and never turn tones around', () => {
    for (const p of BUILTIN_PRESETS) for (const c of ['rgb', 'r', 'g', 'b'] as const) {
      const pts = (p.edit.curve?.[c] ?? []) as [number, number][]
      pts.forEach(([x, y], i) => { for (const v of [x, y]) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1) } if (i) { expect(x, p.id).toBeGreaterThan(pts[i - 1][0]); expect(y, p.id).toBeGreaterThanOrEqual(pts[i - 1][1]) } })
    }
  })
  it('100 % gives exactly the preset values', () => {
    for (const p of BUILTIN_PRESETS) expect(applyPreset(defaultEdit(), p, 100)).toEqual(mergeEdit(defaultEdit(), p.edit))
  })
})

describe('applyPreset', () => {
  it('is pure and leaves untouched fields alone', () => {
    const e = defaultEdit(); e.basic.exposure = 1; e.basic.contrast = 20; e.heals = [{ id: 'h' } as any]
    const before = structuredClone(e)
    const r = applyPreset(e, P({ basic: { contrast: 30 } }), 100)
    expect(e).toEqual(before)
    expect(r.basic).toMatchObject({ exposure: 1, contrast: 30 }); expect(r.heals).toBe(e.heals)
  })
  it('scales from default, including non-zero defaults', () => {
    const p = P({ basic: { exposure: 0.5 }, detail: { sharpen: { amount: 80, radius: 0.8 } }, effects: { vignette: { midpoint: 30 } } })
    const h = applyPreset(defaultEdit(), p, 50), d = applyPreset(defaultEdit(), p, 200)
    expect(h.basic.exposure).toBe(0.25); expect(h.detail.sharpen).toMatchObject({ amount: 60, radius: 0.9 }); expect(h.effects.vignette.midpoint).toBe(40)
    expect(d.basic.exposure).toBe(1); expect(d.detail.sharpen).toMatchObject({ amount: 120, radius: 0.6 }); expect(d.effects.vignette.midpoint).toBe(10)
  })
  it('0 changes nothing and low amounts stay close to an edited photo', () => {
    const e = defaultEdit(); e.basic.contrast = 40
    const p = P({ basic: { contrast: 20 }, look: { id: 'velvia', amount: 100 } })
    expect(applyPreset(e, p, 0)).toEqual(e)
    expect(applyPreset(e, p, 1).basic.contrast).toBeCloseTo(39.8)
    expect(applyPreset(e, p, 50).basic.contrast).toBe(30)
  })
  it('clamps', () => {
    const r = applyPreset(defaultEdit(), P({ basic: { exposure: 4, contrast: 80 }, detail: { noise: { color: 5 } }, effects: { grain: { amount: 80 } } }), 200)
    expect(r.basic).toMatchObject({ exposure: 5, contrast: 100 }); expect(r.detail.noise.color).toBe(0); expect(r.effects.grain.amount).toBe(100)
  })
  it('looks switch at once and scale in strength', () => {
    const p = P({ look: { id: 'velvia', amount: 85 }, bw: { enabled: false } })
    expect(applyPreset(defaultEdit(), p, 50).look).toEqual({ id: 'velvia', amount: 42.5 })
    expect(applyPreset(defaultEdit(), p, 200).look).toEqual({ id: 'velvia', amount: 170 })
    expect(applyPreset(mergeEdit(defaultEdit(), { bw: { enabled: true } }), p, 10).bw.enabled).toBe(false)
    expect(applyPreset(mergeEdit(defaultEdit(), { look: { id: 'velvia', amount: 45 } }), p, 50).look.amount).toBe(65)
  })
  it('white balance modes switch; custom to custom blends', () => {
    expect(applyPreset(defaultEdit(), P({ wb: { mode: 'auto' } }), 30).wb.mode).toBe('auto')
    expect(applyPreset(defaultEdit(), P({ wb: { mode: 'custom', temp: 4000, tint: 5 } }), 30).wb).toEqual({ mode: 'custom', temp: 4000, tint: 5 })
    expect(applyPreset(mergeEdit(defaultEdit(), { wb: { mode: 'custom', temp: 6000 } }), P({ wb: { mode: 'custom', temp: 4000 } }), 50).wb.temp).toBe(5000)
  })
  it('wheels blend as colours, not as angles', () => {
    const p = P({ grade: { shadows: { hue: 200, sat: 20, lum: -10 } } })
    const h = applyPreset(defaultEdit(), p, 50).grade.shadows
    expect(h.hue).toBeCloseTo(200); expect(h.sat).toBeCloseTo(10); expect(h.lum).toBe(-5)
    const wrap = applyPreset(mergeEdit(defaultEdit(), { grade: { shadows: { hue: 350, sat: 20 } } }), P({ grade: { shadows: { hue: 10, sat: 20 } } }), 50).grade.shadows
    expect(Math.min(wrap.hue, 360 - wrap.hue)).toBeLessThan(0.01)
    expect(applyPreset(defaultEdit(), p, 200).grade.shadows.sat).toBeCloseTo(40)
  })
  it('curves move toward identity and never leave 0..1', () => {
    const p = P({ curve: { rgb: [[0, 0.1], [0.5, 0.6], [1, 0.95]] } })
    expect(applyPreset(defaultEdit(), p, 100).curve.rgb).toEqual([[0, 0.1], [0.5, 0.6], [1, 0.95]])
    expect(applyPreset(defaultEdit(), p, 50).curve.rgb).toEqual([[0, 0.05], [0.5, 0.55], [1, 0.975]])
    expect(applyPreset(defaultEdit(), P({ curve: { r: [[0, 0], [0.5, 0.9], [1, 1]] } }), 200).curve.r[1]).toEqual([0.5, 1])
    const e = defaultEdit(); e.curve.rgb = [[0, 0], [0.25, 0.15], [1, 1]]
    expect(applyPreset(e, p, 50).curve.rgb.map((q) => q[0])).toEqual([0, 0.25, 0.5, 1])
  })
  it('curveAt passes through its points and stays monotone', () => {
    const c: [number, number][] = [[0, 0], [0.3, 0.1], [0.6, 0.8], [1, 1]]
    for (const [x, y] of c) expect(curveAt(c, x)).toBeCloseTo(y)
    let y = -1; for (let x = 0; x <= 1; x += 0.01) { const v = curveAt(c, x); expect(v).toBeGreaterThanOrEqual(y - 1e-9); y = v }
  })
  it('crop and masks come along only when the preset has them', () => {
    const crop = { cx: 0.5, cy: 0.5, w: 0.5, h: 0.5, angle: 0, aspect: 1 }
    expect(applyPreset(defaultEdit(), P({ crop }), 50).crop).toEqual(crop)
    expect(applyPreset(mergeEdit(defaultEdit(), { crop }), P({ basic: { contrast: 1 } }), 100).crop).toEqual(crop)
  })
})
