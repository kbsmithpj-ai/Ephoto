import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultEdit, mergeEdit, type EditParams } from '../types/edits'
import { DEFAULT_EXPORT, type Photo, type Recipe, type RecipeStep } from '../types/models'

const h = vi.hoisted(() => ({
  api: {} as Record<string, any>, thumb: vi.fn(), exp: vi.fn(), store: { edits: {} as Record<string, any>, photos: {} as Record<string, any> },
}))
vi.mock('../api/client', () => ({ api: h.api }))
vi.mock('../services/renderPool', () => ({ renderPool: { thumb: h.thumb, export: h.exp, previews: async () => [], idle: async () => {} } }))
vi.mock('../ui/toast', () => ({ toast: { show() {}, error() {}, success() {} } }))

import { BUILTIN_RECIPES, describeStep, runRecipe, syncEdits } from '.'
import { BUILTIN_PRESETS } from '../presets'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'

const photo = (id: string, o: Partial<Photo> = {}) => ({ id, fileName: id + '.RAF', width: 6240, height: 4160, rating: 0, label: null, keywords: ['trip'], copyright: '', flag: null, edited: false, ...o }) as Photo
const recipe = (steps: RecipeStep[], base: Recipe['base'] = 'onTop'): Recipe => ({ id: 'r', name: 'Test', description: '', builtin: false, base, steps })
const EV: Record<string, number> = { a: -3, b: -2, c: -1 }
const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms))
let active = 0, peak = 0

beforeEach(() => {
  h.store.edits = {}; h.store.photos = Object.fromEntries(['a', 'b', 'c'].map((id) => [id, photo(id)])); active = peak = 0
  h.thumb.mockReset()
  h.exp.mockReset().mockImplementation(async (id: string, _e: EditParams, _s: unknown, seq: number) => ({ path: `/out/${id}-${seq}.jpg`, bytes: 1, skipped: false }))
  Object.assign(h.api, {
    info: vi.fn(async (id: string) => ({ id })), prefetch: vi.fn(async () => ({ ok: true })), presets: vi.fn(async () => []),
    getEdit: vi.fn(async (id: string) => ({ edit: h.store.edits[id] ?? null })),
    getEdits: vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, h.store.edits[id] ?? null]))),
    putEdit: vi.fn(async (id: string, e: any) => { h.store.edits[id] = e; return { ...h.store.photos[id], edited: !!e } }),
    putEdits: vi.fn(async (m: Record<string, any>) => { Object.assign(h.store.edits, structuredClone(m)); return Object.keys(m).map((id) => (h.store.photos[id] = { ...h.store.photos[id], edited: !!m[id] })) }),
    patchPhotos: vi.fn(async (ids: string[], s: any) => ids.map((id) => { const { addKeywords, ...rest } = s, p = h.store.photos[id]; return (h.store.photos[id] = { ...p, ...rest, keywords: [...new Set([...(rest.keywords ?? p.keywords), ...(addKeywords ?? [])])] }) })),
    analyze: vi.fn(async (id: string) => { peak = Math.max(peak, ++active); await wait(2); active--; return { tone: { exposure: 0.4, shadows: 20 }, wb: { temp: 5100, tint: 3 }, straighten: { angle: 2, confidence: id === 'a' ? 0.9 : 0.1 }, medianEv: EV[id] ?? -2 } }),
    detectBlemishes: vi.fn(async () => ({ spots: [{ x: 0.4, y: 0.4, r: 0.003, score: 0.9, kind: 'skin' }] })),
  })
  useLibrary.setState({ photos: new Map(Object.entries(h.store.photos)), visible: ['a', 'b', 'c'] })
  useDevelop.setState({ photoId: null, info: null, edit: defaultEdit(), history: [], index: -1 })
})

describe('built-in recipes', () => {
  it('refer to real presets and read well', () => {
    expect(BUILTIN_RECIPES.length).toBeGreaterThanOrEqual(7)
    for (const r of BUILTIN_RECIPES) for (const s of r.steps) {
      if (s.type === 'preset') expect(BUILTIN_PRESETS.map((p) => p.id)).toContain(s.presetId)
      expect(describeStep(s)).toMatch(/^[A-Z].{8,}[^.]$/)
    }
  })
  it('all run', async () => {
    for (const r of BUILTIN_RECIPES) { const p = await runRecipe(r, ['a', 'b', 'c'], () => {}).promise; expect(p.errors, r.name).toEqual([]); expect(p.done).toBe(3) }
  })
})

describe('runRecipe', () => {
  it('runs steps in order, saves in one batch, updates the library and queues thumbnails', async () => {
    const seen: number[] = []
    const p = await runRecipe(recipe([{ type: 'preset', presetId: 'builtin:punch', amount: 50 }, { type: 'autoTone', strength: 50 }, { type: 'autoStraighten' }, { type: 'crop', aspect: 1 }, { type: 'autoWb' }]), ['a', 'b', 'c', 'a'], (x) => seen.push(x.done)).promise
    expect(p).toMatchObject({ done: 3, total: 3, errors: [], outputs: [] })
    expect(h.api.putEdits).toHaveBeenCalledTimes(1)
    expect(h.store.edits.a.basic).toMatchObject({ contrast: 11, exposure: 0.2, shadows: 10 })
    expect(h.store.edits.a.crop.angle).toBe(2); expect(h.store.edits.b.crop.angle).toBe(0); expect(h.store.edits.b.crop.aspect).toBe(1)
    expect(h.store.edits.a.wb).toEqual({ mode: 'auto', temp: 5100, tint: 3 })
    expect(h.thumb).toHaveBeenCalledTimes(3); expect(useLibrary.getState().photos.get('a')!.edited).toBe(true)
    expect(h.api.analyze).toHaveBeenCalledTimes(3) // one analysis per photo, shared by the steps
    expect(peak).toBeLessThanOrEqual(3)
    expect(seen).toEqual([...seen].sort((x, y) => x - y))
  })
  it('evens out exposure across the group, counting edits already there', async () => {
    h.store.edits.a = mergeEdit(defaultEdit(), { basic: { exposure: 1 } }) // -3 + 1 = -2
    await runRecipe(recipe([{ type: 'matchExposure' }]), ['a', 'b', 'c'], () => {}).promise
    expect(h.store.edits.a.basic.exposure).toBe(1); expect(h.store.edits.b).toBeUndefined(); expect(h.store.edits.c.basic.exposure).toBe(-1)
  })
  it('fresh resets the look but not heals', async () => {
    h.store.edits.a = mergeEdit(defaultEdit(), { basic: { clarity: 90 }, heals: [{ id: 'mine', shape: { type: 'spot', x: 0.1, y: 0.1, r: 0.01 } }] as any })
    await runRecipe(recipe([{ type: 'blemish', scope: 'skin', sensitivity: 50 }], 'fresh'), ['a'], () => {}).promise
    expect(h.store.edits.a.basic.clarity).toBe(0); expect(h.store.edits.a.heals.map((x: any) => x.origin)).toEqual([undefined, 'auto'])
  })
  it('isolates a failing photo', async () => {
    const ok = h.api.analyze
    h.api.analyze = vi.fn((id: string) => (id === 'b' ? Promise.reject(new Error('File is missing')) : ok(id)))
    const p = await runRecipe(recipe([{ type: 'autoTone', strength: 100 }, { type: 'matchExposure' }]), ['a', 'b', 'c'], () => {}).promise
    expect(p.errors).toEqual([{ id: 'b', message: 'File is missing' }]); expect(p.done).toBe(3)
    expect(Object.keys(h.store.edits).sort()).toEqual(['a', 'c'])
  })
  it('retries one by one when a batch save is refused', async () => {
    const put = h.api.putEdits
    h.api.putEdits = vi.fn((m: any) => ('b' in m ? Promise.reject(new Error('Locked')) : put(m)))
    const p = await runRecipe(recipe([{ type: 'preset', presetId: 'builtin:punch', amount: 100 }]), ['a', 'b', 'c'], () => {}).promise
    expect(p.errors).toEqual([{ id: 'b', message: 'Locked' }]); expect(Object.keys(h.store.edits).sort()).toEqual(['a', 'c']); expect(p.done).toBe(3)
  })
  it('undo restores edits and metadata exactly', async () => {
    const mine = mergeEdit(defaultEdit(), { basic: { contrast: 12 } })
    h.store.edits.a = mine
    h.store.photos.a.rating = 2; useLibrary.getState().upsert([photo('a', { rating: 2 })])
    const run = runRecipe(recipe([{ type: 'meta', rating: 5, label: 'green', addKeywords: ['client'], copyright: 'Me' }, { type: 'preset', presetId: 'builtin:punch', amount: 100 }]), ['a', 'b'], () => {})
    await run.promise
    expect(useLibrary.getState().photos.get('b')).toMatchObject({ rating: 5, label: 'green', keywords: ['trip', 'client'], copyright: 'Me' })
    await run.undo(); await run.undo()
    expect(h.store.edits.a).toEqual(mine); expect(h.store.edits.b).toBeNull()
    expect(useLibrary.getState().photos.get('a')).toMatchObject({ rating: 2, label: null, keywords: ['trip'], copyright: '' })
    expect(useLibrary.getState().photos.get('b')).toMatchObject({ rating: 0, keywords: ['trip'] })
    expect(h.api.putEdits).toHaveBeenCalledTimes(2)
  })
  it('exports the edit as it was at that step, numbered in selection order, one at a time', async () => {
    let busy = 0, most = 0
    h.exp.mockImplementation(async (id: string, _e: any, _s: any, seq: number) => { most = Math.max(most, ++busy); await wait(3); busy--; if (id === 'b') throw new Error('Disk is full'); return { path: `/out/${id}-${seq}.jpg`, bytes: 1, skipped: false } })
    const run = runRecipe(recipe([{ type: 'settings', sections: ['basic'], edit: { basic: { contrast: 5 } } }, { type: 'export', settings: DEFAULT_EXPORT }, { type: 'settings', sections: ['basic'], edit: { basic: { contrast: 50 } } }]), ['c', 'b', 'a'], () => {})
    const p = await run.promise
    expect(most).toBe(1); expect(p.outputs.sort()).toEqual(['/out/a-3.jpg', '/out/c-1.jpg'])
    expect(h.exp.mock.calls.every((c) => c[1].basic.contrast === 5)).toBe(true); expect(h.store.edits.a.basic.contrast).toBe(50)
    expect(p.errors).toEqual([{ id: 'b', message: 'Disk is full' }]); expect(p.done).toBe(3)
  })
  it('cancel stops early and leaves unfinished photos alone', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => 'p' + i)
    for (const id of ids) h.store.photos[id] = photo(id)
    useLibrary.setState({ photos: new Map(Object.entries(h.store.photos)) })
    const run = runRecipe(recipe([{ type: 'autoTone', strength: 100 }]), ids, () => {})
    await wait(12); run.cancel()
    const p = await run.promise
    expect(p.done).toBeGreaterThan(0); expect(p.done).toBeLessThan(30); expect(p.errors).toEqual([]); expect(p.current).toBe('Stopped')
    expect(Object.keys(h.store.edits)).toHaveLength(p.done)
    await run.undo(); expect(Object.values(h.store.edits).every((e) => e === null)).toBe(true)
  })
  it('keeps the photo open in Develop in step, and its autosave from overwriting', async () => {
    await useDevelop.getState().open('a')
    useDevelop.getState().update({ basic: { clarity: 7 } }, 'Clarity') // pending autosave
    const run = runRecipe(recipe([{ type: 'settings', sections: ['basic'], edit: { basic: { contrast: 30 } } }]), ['a'], () => {})
    await run.promise
    expect(useDevelop.getState().edit.basic).toMatchObject({ clarity: 7, contrast: 30 })
    await useDevelop.getState().flush(); await wait(520)
    expect(h.store.edits.a.basic).toMatchObject({ clarity: 7, contrast: 30 })
    useDevelop.getState().undo(); expect(useDevelop.getState().edit.basic.contrast).toBe(0)
    await run.undo()
    expect(useDevelop.getState().edit.basic).toMatchObject({ clarity: 7, contrast: 0 })
  })
  it('undo leaves alone what was changed afterwards', async () => {
    const run = runRecipe(recipe([{ type: 'meta', rating: 3, label: 'green', addKeywords: ['client'] }, { type: 'settings', sections: ['basic'], edit: { basic: { contrast: 30 } } }]), ['a', 'b'], () => {})
    await run.promise
    h.store.edits.a = mergeEdit(h.store.edits.a, { basic: { exposure: 1 } })
    useLibrary.getState().upsert([(h.store.photos.a = { ...h.store.photos.a, rating: 5, keywords: ['trip', 'client', 'hero'] })])
    expect(await run.undo()).toBe(1)
    expect(h.store.edits.a.basic).toMatchObject({ contrast: 30, exposure: 1 }); expect(h.store.edits.b).toBeNull()
    expect(useLibrary.getState().photos.get('a')).toMatchObject({ rating: 5, label: null, keywords: ['trip', 'hero'] })
    expect(useLibrary.getState().photos.get('b')).toMatchObject({ rating: 0, label: null, keywords: ['trip'] })
  })
  it('undo still works after viewing a photo filled in its heal sources', async () => {
    const run = runRecipe(recipe([{ type: 'blemish', scope: 'skin', sensitivity: 50 }]), ['a'], () => {})
    await run.promise
    h.store.edits.a.heals[0].source = { dx: 0.1, dy: 0 }
    expect(await run.undo()).toBe(0); expect(h.store.edits.a).toBeNull()
  })
  it('counts the healed spots per photo, and leaves photos without any as they were', async () => {
    const spot = (x: number) => ({ x, y: 0.4, r: 0.003, score: 0.9, minSensitivity: 10, kind: 'skin' })
    h.api.detectBlemishes = vi.fn(async (id: string) => ({ spots: id === 'a' ? [spot(0.2), spot(0.6)] : id === 'b' ? [spot(0.3)] : [] }))
    h.store.edits.b = mergeEdit(defaultEdit(), { basic: { contrast: 12 }, heals: [{ id: 'mine', shape: { type: 'spot', x: 0.3, y: 0.4, r: 0.01 } }] as any })
    const run = runRecipe(recipe([{ type: 'blemish', scope: 'skin', sensitivity: 50 }]), ['a', 'b', 'c'], () => {}), p = await run.promise
    expect(p).toMatchObject({ done: 3, errors: [], healed: { a: 2 } }); expect(Object.keys(p.healed)).toEqual(['a'])
    expect(h.store.edits.a.heals).toHaveLength(2); expect(h.store.edits.b.heals).toHaveLength(1); expect(h.store.edits.c).toBeUndefined()
    expect(await run.undo()).toBe(0); expect(h.store.edits.a).toBeNull(); expect(h.store.edits.b.heals).toHaveLength(1)
  })
  it('never overwrites a photo edited while it runs', async () => {
    let edited = false
    const analyze = h.api.analyze
    h.api.analyze = vi.fn(async (id: string) => { const a = await analyze(id); if (id === 'b' && !edited) { edited = true; h.store.edits.b = mergeEdit(defaultEdit(), { basic: { contrast: 33 } }) } return a })
    const run = runRecipe(recipe([{ type: 'meta', rating: 4 }, { type: 'autoTone', strength: 100 }]), ['a', 'b'], () => {}), p = await run.promise
    expect(p.errors).toMatchObject([{ id: 'b', message: expect.stringContaining('your version was kept') }]); expect(p.done).toBe(2)
    expect(h.store.edits.b.basic).toMatchObject({ contrast: 33, exposure: 0 }); expect(h.store.photos.b.rating).toBe(0); expect(h.store.photos.a.rating).toBe(4)
    await run.undo(); expect(h.store.edits.b.basic.contrast).toBe(33)
  })
  it('a cancelled recipe rates only the photos it finished', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => 'p' + i)
    for (const id of ids) h.store.photos[id] = photo(id)
    useLibrary.setState({ photos: new Map(Object.entries(h.store.photos)) })
    const run = runRecipe(recipe([{ type: 'meta', rating: 4 }, { type: 'autoTone', strength: 100 }]), ids, () => {})
    await wait(12); run.cancel()
    const p = await run.promise, rated = ids.filter((id) => h.store.photos[id].rating === 4)
    expect(p.done).toBeLessThan(30); expect(rated.sort()).toEqual(Object.keys(h.store.edits).sort())
  })
  it('works with ratings alone, and exports carry a run id', async () => {
    const p = await runRecipe(recipe([{ type: 'meta', rating: 4 }, { type: 'export', settings: DEFAULT_EXPORT }]), ['a', 'b'], () => {}).promise
    expect(p).toMatchObject({ done: 2, errors: [] }); expect(h.store.photos.b.rating).toBe(4); expect(h.api.putEdits).not.toHaveBeenCalled()
    const runs = h.exp.mock.calls.map((c) => c[2].run); expect(runs[0]).toBeTruthy(); expect(new Set(runs).size).toBe(1)
  })
  it('refuses to start with a deleted preset', async () => {
    await expect(runRecipe(recipe([{ type: 'preset', presetId: 'gone', amount: 100 }]), ['a'], () => {}).promise).rejects.toThrow(/deleted/)
    expect(h.api.putEdits).not.toHaveBeenCalled()
  })
  it('uses the user’s own presets', async () => {
    h.api.presets = vi.fn(async () => [{ id: 'mine', name: 'Mine', group: 'x', builtin: false, edit: { basic: { contrast: 33 } } }])
    await runRecipe(recipe([{ type: 'preset', presetId: 'mine', amount: 100 }]), ['a'], () => {}).promise
    expect(h.store.edits.a.basic.contrast).toBe(33)
  })
})

describe('syncEdits', () => {
  it('copies only the chosen sections, saves only what changed, and undoes', async () => {
    const from = mergeEdit(defaultEdit(), { basic: { contrast: 10 }, look: { id: 'velvia' }, heals: [{ id: 'x' }] as any })
    h.store.edits.b = mergeEdit(defaultEdit(), { basic: { contrast: 10 }, effects: { fade: 5 } })
    const r = await syncEdits(['a', 'b'], from, ['basic'])
    expect(h.store.edits.a.basic.contrast).toBe(10); expect(h.store.edits.a.look.id).toBe('auto'); expect(h.store.edits.a.heals).toEqual([])
    expect(Object.keys(h.api.putEdits.mock.calls[0][0])).toEqual(['a'])
    await r.undo(); expect(h.store.edits.a).toBeNull(); expect(h.store.edits.b.effects.fade).toBe(5)
  })
  it('refits a crop to an upright photo', async () => {
    useLibrary.getState().upsert([photo('b', { width: 4160, height: 6240 })])
    const from = mergeEdit(defaultEdit(), { crop: { cx: 0.5, cy: 0.5, w: 4160 / 6240, h: 1, angle: 0, aspect: 1 } })
    await syncEdits(['a', 'b'], from, ['crop'], { width: 6240, height: 4160 })
    expect(h.store.edits.a.crop).toEqual(from.crop)
    const c = h.store.edits.b.crop; expect((c.w * 4160) / (c.h * 6240)).toBeCloseTo(1); expect(c.w).toBeCloseTo(1)
  })
})

describe('describeStep', () => {
  it.each<[RecipeStep, string]>([
    [{ type: 'preset', presetId: 'builtin:punch', amount: 60 }, 'Apply “Punch” at 60%'],
    [{ type: 'crop', aspect: 0.8 }, 'Crop to 4:5, centered'],
    [{ type: 'meta', rating: 1, addKeywords: ['a'] }, 'Rate 1 star and add keyword “a”'],
    [{ type: 'settings', edit: {}, sections: ['look', 'basic'] }, 'Set film look and light & presence'],
    [{ type: 'export', settings: { ...DEFAULT_EXPORT, dest: '/Users/k/Pictures/Web' } }, 'Export JPEG at 92%, full size, to Web'],
  ])('%o', (s, t) => expect(describeStep(s)).toBe(t))
})
