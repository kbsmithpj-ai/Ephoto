import { beforeEach, expect, test, vi } from 'vitest'
import { defaultEdit } from '../types/edits'

const h = vi.hoisted(() => ({ put: vi.fn(), edits: {} as Record<string, unknown>, gate: {} as Record<string, Promise<void>> }))
vi.mock('../services/renderPool', () => ({ renderPool: { thumb: vi.fn() } }))
vi.mock('../api/client', () => ({ api: {
  info: async (id: string) => { await h.gate[id]; if (id === 'missing') throw new Error('gone'); return { id } },
  getEdit: async (id: string) => ({ edit: h.edits[id] ?? null }),
  putEdit: h.put, prefetch: async () => ({ ok: true }),
} }))
import { useDevelop } from './develop'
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
