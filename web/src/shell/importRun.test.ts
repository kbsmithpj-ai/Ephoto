import { beforeEach, expect, test, vi } from 'vitest'
import type { Job, Photo } from '../types/models'

const h = vi.hoisted(() => ({ jobs: 0, ends: {} as Record<string, (j: unknown) => void>, recipe: vi.fn(async () => null) }))
vi.mock('../api/client', () => ({ api: { importPaths: async () => ({ id: `job${++h.jobs}` }) } }))
vi.mock('../batch/run', () => ({ nPhotos: (n: number) => `${n} photos`, runRecipeJob: h.recipe, applyPresetTo: vi.fn(), useStyles: { getState: () => ({ recipes: [{ id: 'bw' }], presets: [] }) } }))
vi.mock('./session', () => ({ putJob: vi.fn(), whenJobEnds: (id: string) => new Promise((r) => { h.ends[id] = r }), useSession: { getState: () => ({ settings: {} }) } }))
vi.mock('../ui/toast', () => ({ toast: { show() {}, error() {}, success() {} } }))
import { useLibrary } from '../state/library'
import { filesFromDrop, startImport, withoutPairs } from './importRun'

beforeEach(() => useLibrary.setState({ photos: new Map() }))
test('two imports at once keep to their own photos', async () => {
  await startImport({ paths: ['/1'], recursive: true, mode: 'add', then: 'recipe:bw' }); await startImport({ paths: ['/2'], recursive: true, mode: 'add' })
  useLibrary.getState().upsert([['a', 'i1'], ['b', 'i2'], ['c', 'i1']].map(([id, importId]) => ({ id, importId, fileName: id, keywords: [] }) as unknown as Photo))
  h.ends.job1({ id: 'job1', state: 'done', message: '', importId: 'i1' } as Job)
  await vi.waitFor(() => expect(h.recipe).toHaveBeenCalled(), 2000)
  expect((h.recipe.mock.calls[0] as unknown[])[1]).toEqual(['a', 'c'])
})
test('a RAW and its camera JPEG dropped together are one photo', () => {
  const f = (n: string) => new File([], n), r = withoutPairs(['DSCF1.RAF', 'dscf1.JPG', 'DSCF2.JPG', 'DSCF1.tif'].map(f))
  expect(r.files.map((x) => x.name)).toEqual(['DSCF1.RAF', 'DSCF2.JPG', 'DSCF1.tif']); expect(r.paired).toBe(1)
})
test('one file that can’t be read does not hide the rest of a dropped folder', async () => {
  const file = (name: string, ok = true) => ({ name, fullPath: '/day/' + name, isFile: true, file: (yes: (f: File) => void, no: (e: Error) => void) => (ok ? yes(new File([], name)) : no(new Error('gone'))) })
  const batches = [[file('1.RAF', false), file('2.RAF'), file('3.RAF')], []]
  const folder = { name: 'day', isFile: false, isDirectory: true, fullPath: '/day', createReader: () => ({ readEntries: (yes: (e: unknown[]) => void) => yes(batches.shift()!) }) }
  const files = await filesFromDrop({ items: [{ webkitGetAsEntry: () => folder }], files: [] } as unknown as DataTransfer)
  expect(files.map((f) => f.name)).toEqual(['2.RAF', '3.RAF'])
})
