import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Job, Photo } from '../types/models'

const h = vi.hoisted(() => ({ jobs: 0, ends: {} as Record<string, (j: unknown) => void>, recipe: vi.fn(async () => null), upload: vi.fn(), said: [] as string[] }))
vi.mock('../api/client', () => ({ api: { upload: h.upload, importPaths: async () => ({ id: `job${++h.jobs}` }) } }))
vi.mock('../batch/run', () => ({ nPhotos: (n: number) => `${n} photos`, runRecipeJob: h.recipe, applyPresetTo: vi.fn(), useStyles: { getState: () => ({ recipes: [{ id: 'bw' }], presets: [] }) } }))
vi.mock('./session', () => ({ putJob: vi.fn(), whenJobEnds: (id: string) => new Promise((r) => { h.ends[id] = r }), useSession: { getState: () => ({ settings: {} }) } }))
vi.mock('../ui/toast', () => ({ toast: { show: (t: string) => h.said.push(t), error() {}, success: (t: string) => h.said.push(t) } }))
import { EMPTY_FILTER } from '../types/models'
import { useLibrary } from '../state/library'
import { droppedFolder, filesFromDrop, startImport, uploadFiles, withoutPairs } from './importRun'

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
  expect(droppedFolder(files)).toBe('day'); expect(droppedFolder([...files, new File([], '4.RAF')])).toBe('')
})
test('a dropped file whose entry can’t be opened is still read', async () => {
  const entry = { name: '1.RAF', fullPath: '/1.RAF', isFile: true, file: (_: unknown, no: (e: Error) => void) => no(new Error('no path')) }
  const files = await filesFromDrop({ items: [{ webkitGetAsEntry: () => entry, getAsFile: () => new File([], '1.RAF') }], files: [] } as unknown as DataTransfer)
  expect(files.map((f) => f.name)).toEqual(['1.RAF'])
})

describe('after a drop', () => {
  const photo = (id: string, importId: string, importedAt: string) => ({ id, importId, importedAt, fileName: id, takenAt: '2019', keywords: [], rating: 0 }) as unknown as Photo
  const drop = (...names: string[]) => uploadFiles(names.map((n) => new File([], n))), s = () => useLibrary.getState()
  let win: EventTarget
  beforeEach(() => {
    vi.stubGlobal('window', (win = new EventTarget())); h.said.length = 0
    h.upload.mockImplementation(async (f: File, importId: string) => s().photos.get(f.name) ?? photo(f.name, importId, '2026-02'))
    useLibrary.setState({ view: 'grid', source: { kind: 'all' }, filter: EMPTY_FILTER, selection: new Set(), activeId: null }); s().upsert([photo('old', 'i0', '2026-01')])
    return () => vi.unstubAllGlobals()
  })
  test('the new photos are shown and selected, even past a filter', async () => {
    s().setFilter({ ratingMin: 3 }); await drop('a', 'b')
    expect(s().visible).toEqual(['a', 'b']); expect(s().targets()).toEqual(['a', 'b']); expect(s().activeId).toBe('a'); expect(h.said).toEqual(['2 photos added'])
  })
  test('a photo that was here already is shown, not counted as added', async () => {
    await drop('old'); expect(h.said).toEqual(['That photo is here already']); expect(s().activeId).toBe('old')
    await drop('old', 'a'); expect(h.said[1]).toBe('1 photos added'); expect(s().targets().sort()).toEqual(['a', 'old'])
  })
  test('someone who went on working stays where they are', async () => {
    const done = drop('a'); win.dispatchEvent(new Event('pointerdown')); await done
    expect(s().source.kind).toBe('all'); expect(s().activeId).toBe(null); expect(h.said).toEqual(['1 photos added'])
  })
})
