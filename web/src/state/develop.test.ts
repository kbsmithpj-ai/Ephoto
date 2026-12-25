import { beforeEach, expect, test, vi } from 'vitest'
import { defaultEdit } from '../types/edits'

const h = vi.hoisted(() => ({ put: vi.fn(), edits: {} as Record<string, unknown>, gate: {} as Record<string, Promise<void>> }))
vi.mock('../services/renderPool', () => ({ renderPool: { thumb: vi.fn() } }))
vi.mock('../api/client', () => ({ api: {
  info: async (id: string) => { await h.gate[id]; if (id === 'missing') throw new Error('gone'); return { id, width: 6240, height: 4160 } },
  getEdit: async (id: string) => ({ edit: h.edits[id] ?? null }),
  putEdit: h.put, prefetch: async () => ({ ok: true }),
} }))
import { useDevelop } from './develop'
import { openPhoto, patch, setTool, ui } from '../develop/actions'
import '../develop/tools/heal'
const d = () => useDevelop.getState()

beforeEach(async () => { h.put.mockReset(); h.put.mockImplementation(async (id: string) => ({ id })); h.gate = {}; await d().flush(); d().close(); h.put.mockClear() })

test('nothing done while a photo loads can reach either photo', async () => {
  await d().open('a')
  d().update({ basic: { exposure: 2 } }, 'Exposure'); d().copy()
  let go!: () => void
  h.gate.b = new Promise((r) => { go = r })
  const opening = d().open('b')
  d().undo(); d().paste(); d().resetAll(); d().update({ basic: { contrast: 50 } }, 'Contrast'); d().commit('x')
  go(); await opening; await d().flush()
  expect(h.put.mock.calls.map((c) => c[0])).toEqual(['a'])
  expect(d().edit).toEqual(defaultEdit())
})
test('a photo that fails to open keeps nothing from the last one', async () => {
  await d().open('a'); d().update({ basic: { exposure: 2 } }, 'Exposure'); await d().flush(); h.put.mockClear()
  await d().open('missing'); d().undo(); d().update({ basic: { exposure: 1 } }, 'x'); await d().flush()
  expect(d().loading).toBe('error'); expect(h.put).not.toHaveBeenCalled(); expect(d().edit).toEqual(defaultEdit())
})
test('a failed save is retried after moving to another photo', async () => {
  h.put.mockRejectedValueOnce(new Error('offline'))
  await d().open('a'); d().update({ basic: { exposure: 2 } }, 'Exposure')
  await d().open('b'); await new Promise((r) => setTimeout(r)); d().update({ basic: { exposure: 1 } }, 'Exposure'); await d().flush()
  expect(h.put.mock.calls.map((c) => [c[0], c[1].basic.exposure])).toEqual([['a', 2], ['a', 2], ['b', 1]])
})
test('coming back to a photo whose save is unfinished shows the newest edit', async () => {
  let go!: () => void
  h.put.mockImplementationOnce(async (id: string) => { await new Promise<void>((r) => { go = r }); return { id } })
  await d().open('a'); d().update({ basic: { exposure: 2 } }, 'Exposure')
  await d().open('b'); await d().open('a')
  expect(d().edit.basic.exposure).toBe(2)
  d().update({ basic: { contrast: 5 } }, 'Contrast')
  const all = d().flush(); await new Promise((r) => setTimeout(r)); expect(h.put).toHaveBeenCalledTimes(1) // the second save waits for the first
  go(); await all
  expect(h.put.mock.calls.map((c) => [c[1].basic.exposure, c[1].basic.contrast])).toEqual([[2, 0], [2, 5]])
})
test('a save that failed is what the photo opens with', async () => {
  h.put.mockRejectedValueOnce(new Error('offline'))
  await d().open('a'); d().update({ basic: { exposure: 2 } }, 'Exposure'); await d().flush(); d().close()
  await d().open('a'); expect(d().edit.basic.exposure).toBe(2)
})
test('a save that failed never replaces a newer one that arrived', async () => {
  let fail!: () => void
  h.put.mockImplementationOnce(() => new Promise((_, no) => { fail = () => no(new Error('offline')) }))
  await d().open('a'); d().update({ basic: { exposure: 1 } }, 'Exposure'); const first = d().flush(); await new Promise((r) => setTimeout(r))
  d().update({ basic: { exposure: 2 } }, 'Exposure'); const second = d().flush()
  fail(); await first; await second; await d().open('b'); await d().flush()
  expect(h.put.mock.calls.map((c) => c[1].basic.exposure)).toEqual([1, 2])
})
test('batch work wins over a save that fails after it', async () => {
  let fail!: () => void
  h.put.mockImplementationOnce(() => new Promise((_, no) => { fail = () => no(new Error('offline')) }))
  await d().open('a'); d().update({ basic: { exposure: 1 } }, 'Exposure'); const first = d().flush(); await new Promise((r) => setTimeout(r))
  d().replaceEdit('a', { ...defaultEdit(), look: { id: 'velvia', amount: 100 } }, 'Recipe'); fail(); await first; await d().open('b'); await d().flush()
  expect(h.put).toHaveBeenCalledTimes(1)
})
test('a save still waiting its turn never lands on top of batch work', async () => {
  let go!: () => void
  h.put.mockImplementationOnce(async (id: string) => { await new Promise<void>((r) => { go = r }); return { id } })
  await d().open('a'); d().update({ basic: { exposure: 1 } }, 'Exposure'); void d().flush(); await new Promise((r) => setTimeout(r))
  d().update({ basic: { exposure: 2 } }, 'Exposure'); const all = d().flush()
  d().replaceEdit('a', { ...defaultEdit(), look: { id: 'velvia', amount: 100 } }, 'Recipe'); go(); await all; await d().flush()
  expect(h.put.mock.calls.map((c) => c[1].basic.exposure)).toEqual([1])
})
test('the crop tool stays usable on the next photo', async () => {
  await d().open('a'); setTool('crop'); await d().open('b')
  expect(d().tool).toBe('crop'); expect(ui().crop).toMatchObject({ w: 1, h: 1 })
  setTool('crop'); expect(ui().crop).toBeNull()
})
test('a change after batch work still waits for the save before it', async () => {
  let go!: () => void
  h.put.mockImplementationOnce(async (id: string) => { await new Promise<void>((r) => { go = r }); return { id } })
  await d().open('a'); d().update({ basic: { exposure: 1 } }, 'Exposure'); void d().flush(); await new Promise((r) => setTimeout(r))
  d().replaceEdit('a', { ...defaultEdit(), look: { id: 'velvia', amount: 100 } }, 'Recipe'); d().update({ basic: { contrast: 5 } }, 'Contrast')
  const all = d().flush(); await new Promise((r) => setTimeout(r)); expect(h.put).toHaveBeenCalledTimes(1)
  go(); await all; expect(h.put.mock.calls[1][1]).toMatchObject({ look: { id: 'velvia' }, basic: { contrast: 5 } })
})
test('the crop tool follows a crop that changes under it instead of putting the old one back', async () => {
  await d().open('a'); setTool('crop')
  d().update({ crop: { cx: 0.3, cy: 0.3, w: 0.4, h: 0.4, angle: 0, aspect: null } }, 'Snapshot'); setTool('crop')
  expect(d().edit.crop).toMatchObject({ cx: 0.3, w: 0.4 })
})
test('a drag that is still going when another photo opens changes neither photo', async () => {
  const { useDrag } = await import('../develop/params'), on: Record<string, (e: unknown) => void> = {}
  vi.stubGlobal('addEventListener', (k: string, f: (e: unknown) => void) => { on[k] = f })
  const move = vi.fn(), up = vi.fn(), at = (clientX: number) => ({ button: 0, pointerId: 1, clientX, clientY: 0, preventDefault() {}, stopPropagation() {} })
  await d().open('a'); useDrag(() => ({ move, up }))(at(0) as never); on.pointermove(at(9)); expect(move).toHaveBeenCalledTimes(1)
  await d().open('b'); on.pointermove(at(20)); on.pointerup(at(20))
  expect(move).toHaveBeenCalledTimes(1); expect(up).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
test('a slider still held when another photo opens keeps its change on its own photo', async () => {
  const { drag } = await import('../ui/kit'), track = new EventTarget(), at = (x: number) => Object.assign(new Event('pointermove'), { clientX: x })
  vi.stubGlobal('document', { activeElement: track })
  await d().open('a'); drag(track, (e) => patch('basic.exposure', e.clientX, 'Exposure', false), () => d().commit('Exposure'))
  track.dispatchEvent(at(1)); openPhoto('b'); await vi.waitFor(() => expect(d().info?.id).toBe('b'))
  track.dispatchEvent(at(2)); track.dispatchEvent(new Event('pointerup')); await d().flush()
  expect(h.put.mock.calls.map((c) => [c[0], c[1].basic.exposure])).toEqual([['a', 1]])
  vi.unstubAllGlobals()
})
