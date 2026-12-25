import { api } from '../api/client'
import { applyPreset, BUILTIN_PRESETS } from '../presets'
import { renderPool } from '../services/renderPool'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import type { EditParams, SectionKey } from '../types/edits'
import { defaultEdit, normalizeEdit, SECTIONS, uid } from '../types/edits'
import type { AnalyzeResult, ExportSettings, Photo, Preset, Recipe, RecipeStep } from '../types/models'
import { addSpots, applyAutoTone, applySettings, copyTo, cropTo, freshBase, matchDeltas, straighten, turnedSize, type PhotoSize } from './steps'
export { BUILTIN_RECIPES } from './builtin'

export interface RecipeProgress { /** photos finished, including failed ones */ done: number; total: number; current: string; errors: { id: string; message: string }[]; outputs: string[] }
export interface RecipeRun { promise: Promise<RecipeProgress>; cancel(): void; /** put back each photo's previous edit + metadata, except where it was changed since. Resolves to the number of photos left alone */ undo(): Promise<number> }

type Edits = Record<string, EditParams | null>
type Meta = Pick<Photo, 'rating' | 'label' | 'keywords' | 'copyright'>
const metaOf = (p: Photo): Meta => ({ rating: p.rating, label: p.label, keywords: [...p.keywords], copyright: p.copyright })
type Step<T extends RecipeStep['type']> = Extract<RecipeStep, { type: T }>
const CONCURRENCY = 3, BATCH = 100, SAVE_DELAY = 300

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const chunks = <T>(v: T[], n: number): T[][] => Array.from({ length: Math.ceil(v.length / n) }, (_, i) => v.slice(i * n, i * n + n))
const message = (e: unknown) => (e as Error)?.message || 'Something went wrong with this photo'
const photoOf = (id: string) => useLibrary.getState().photos.get(id)

/** run fn over items, n at a time, in order of start */
async function pool<T>(items: T[], n: number, signal: AbortSignal | null, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length && !signal?.aborted) await fn(items[next++]) }))
}

async function loadEdits(ids: string[]): Promise<Edits> {
  const out: Edits = {}
  for (const c of chunks(ids, BATCH * 2)) Object.assign(out, await api.getEdits(c))
  return out
}

/** Save edits, refresh the grid and the open Develop photo, queue thumbnails. If a batch is refused, each photo is tried alone. */
async function saveEdits(edits: Edits, label: string, onError?: (id: string, e: unknown) => void): Promise<string[]> {
  const saved: string[] = []
  const done = (ids: string[], photos: Photo[]) => {
    useLibrary.getState().upsert(photos)
    for (const id of ids) {
      const e = edits[id] ?? defaultEdit()
      saved.push(id)
      renderPool.thumb(id, e)
      useDevelop.getState().replaceEdit(id, e, label)
    }
  }
  for (const ids of chunks(Object.keys(edits), BATCH)) {
    const pick = (list: string[]): Edits => Object.fromEntries(list.map((id) => [id, edits[id] && !same(edits[id], defaultEdit()) ? edits[id] : null]))
    try { done(ids, await api.putEdits(pick(ids))) } catch (err) {
      if (ids.length === 1 || !onError) { if (!onError) throw err; onError(ids[0], err); continue }
      for (const id of ids) try { done([id], await api.putEdits(pick([id]))) } catch (e) { onError(id, e) }
    }
  }
  return saved
}

/** Is the stored edit still the one we know? Automatic heal sources are filled in when a photo is viewed; that is not a change. */
function unchanged(now: EditParams | null, known: EditParams | null): boolean {
  const n = normalizeEdit(now), k = normalizeEdit(known)
  return same({ ...n, heals: n.heals.map((h, i) => (k.heals[i]?.id === h.id && !k.heals[i].source ? { ...h, source: k.heals[i].source } : h)) }, k)
}
/** Undo for many photos: later work wins, so only photos that still hold exactly what was written go back. Resolves to the number left alone. */
export async function restoreEdits(wrote: Edits, before: Edits, label: string): Promise<number> {
  const ids = Object.keys(wrote)
  if (!ids.length) return 0
  await useDevelop.getState().flush()
  const now = await loadEdits(ids), back = ids.filter((id) => unchanged(now[id], wrote[id]))
  await saveEdits(Object.fromEntries(back.map((id) => [id, before[id] ? normalizeEdit(before[id]) : null])), label)
  return ids.length - back.length
}

async function resolvePresets(steps: RecipeStep[]): Promise<Map<string, Preset>> {
  const map = new Map(BUILTIN_PRESETS.map((p) => [p.id, p]))
  const need = steps.filter((s): s is Step<'preset'> => s.type === 'preset').map((s) => s.presetId).filter((id) => !map.has(id))
  if (need.length) {
    for (const p of await api.presets()) map.set(p.id, p)
    if (need.some((id) => !map.has(id))) throw new Error('This recipe uses a preset that has been deleted. Edit the recipe and choose another one.')
  }
  return map
}

/**
 * Run a recipe over photos. Edit steps run in order, a few photos at a time; `matchExposure` waits for the whole group.
 * A photo that fails keeps its old edit and is listed in errors; the rest carry on. Never rejects for single photos,
 * only when nothing could be started (server gone, preset deleted).
 */
export function runRecipe(r: Recipe, idsIn: string[], on: (p: RecipeProgress) => void): RecipeRun {
  const ids = [...new Set(idsIn)], ctrl = new AbortController(), { signal } = ctrl
  const state: RecipeProgress = { done: 0, total: ids.length, current: 'Getting ready', errors: [], outputs: [] }
  const emit = (current?: string) => { if (current) state.current = current; on({ ...state, errors: [...state.errors], outputs: [...state.outputs] }) }
  const failed = new Set<string>()
  const fail = (id: string, e: unknown) => {
    if (failed.has(id) || (signal.aborted && (e as Error)?.name === 'AbortError')) return
    failed.add(id); state.errors.push({ id, message: message(e) }); state.done++; emit()
  }
  let before: Edits = {}
  const wrote: Edits = {}, runId = uid()
  const metaWrote = new Map<string, { before: Meta; after: Meta }>(), metaSet: Parameters<typeof api.patchPhotos>[1] = {}

  const main = async (): Promise<RecipeProgress> => {
    if (!ids.length) return state
    emit()
    const presets = await resolvePresets(r.steps)
    await useDevelop.getState().flush()
    before = await loadEdits(ids)
    const loadedAt = Date.now()

    // ---- metadata, written with each finished photo and before its export
    for (const m of r.steps) if (m.type === 'meta') {
      if (m.rating !== undefined) metaSet.rating = m.rating
      if (m.label !== undefined) metaSet.label = m.label
      if (m.copyright !== undefined) metaSet.copyright = m.copyright
      if (m.addKeywords?.length) metaSet.addKeywords = [...new Set([...(metaSet.addKeywords ?? []), ...m.addKeywords])]
    }
    const hasMeta = Object.keys(metaSet).length > 0
    const writeMeta = async (list: string[]) => {
      const was = new Map(list.flatMap((id) => { const p = photoOf(id); return p ? [[id, metaOf(p)] as const] : [] }))
      const now = await api.patchPhotos(list, metaSet)
      for (const p of now) { const b = was.get(p.id); if (b) metaWrote.set(p.id, { before: b, after: metaOf(p) }) }
      useLibrary.getState().upsert(now)
    }

    // ---- edits
    const steps = r.steps.filter((s) => s.type !== 'meta')
    const start = (id: string) => { const e = normalizeEdit(before[id]); return r.base === 'fresh' ? freshBase(e) : e }
    const edits = new Map(ids.map((id) => [id, start(id)] as const))
    const exportsOf = new Map<string, { settings: ExportSettings; edit: EditParams }[]>()
    const analysed = new Map<string, Promise<AnalyzeResult>>()
    const analyze = (id: string) => { let a = analysed.get(id); if (!a) analysed.set(id, a = api.analyze(id)); return a }
    const live = () => ids.filter((id) => !failed.has(id))

    const run = async (id: string, s: RecipeStep): Promise<void> => {
      const e = edits.get(id)!, photo = photoOf(id)
      const set = (n: EditParams) => void edits.set(id, n)
      const sized = (): Photo => { if (!photo?.width || !photo.height) throw new Error('This photo is no longer in the library'); return photo }
      if (s.type === 'preset') set(applyPreset(e, presets.get(s.presetId)!, s.amount))
      else if (s.type === 'settings') set(applySettings(e, s, photo))
      else if (s.type === 'autoTone') set(applyAutoTone(e, (await analyze(id)).tone, s.strength))
      else if (s.type === 'autoWb') { const { wb } = await analyze(id); set({ ...e, wb: { mode: 'auto', temp: Math.round(wb.temp), tint: Math.round(wb.tint) } }) }
      else if (s.type === 'autoStraighten') set(straighten(e, (await analyze(id)).straighten, turnedSize(sized(), e)))
      else if (s.type === 'crop') set(cropTo(e, s.aspect, turnedSize(sized(), e)))
      else if (s.type === 'blemish') set(addSpots(e, (await api.detectBlemishes(id, { scope: s.scope, sensitivity: s.sensitivity }, signal)).spots, sized()))
      else if (s.type === 'export') exportsOf.set(id, [...(exportsOf.get(id) ?? []), { settings: s.settings, edit: e }])
    }

    // finished edits are saved in small batches while the rest are still being worked on
    let queue: string[] = [], timer: ReturnType<typeof setTimeout> | undefined, saving: Promise<void> = Promise.resolve()
    const flush = (): Promise<void> => {
      clearTimeout(timer); timer = undefined
      const list = queue; queue = []
      if (list.length) saving = saving.then(async () => {
        try {
          await useDevelop.getState().flush()
          const now = await loadEdits(list)
          for (const id of list) if (!unchanged(now[id], before[id])) fail(id, new Error('You edited this photo while the recipe was running, so your version was kept. Apply the recipe again to add it.'))
        } catch (e) { for (const id of list) fail(id, e); return }
        const put = Object.fromEntries(list.filter((id) => !failed.has(id) && changed(id)).map((id) => [id, edits.get(id)!]))
        for (const id of await saveEdits(put, r.name, fail)) wrote[id] = put[id]
        const ok = list.filter((id) => !failed.has(id))
        if (hasMeta && ok.length) try { await writeMeta(ok) } catch { for (const id of ok) try { await writeMeta([id]) } catch (e) { fail(id, e) } }
        state.done += ok.filter((id) => !failed.has(id) && !exportsOf.has(id)).length
        emit()
      })
      return saving
    }
    const changed = (id: string) => !same(edits.get(id), normalizeEdit(before[id]))
    let exporting: Promise<void> = Promise.resolve()
    const finish = (id: string): Promise<void> | void => {
      if (hasMeta || changed(id)) { queue.push(id); if (queue.length >= BATCH) void flush(); else timer ??= setTimeout(() => void flush(), SAVE_DELAY) }
      else if (!exportsOf.has(id)) { state.done++; emit() }
      const jobs = exportsOf.get(id)
      if (!jobs) return
      const seq = ids.indexOf(id) + 1
      // one full-size render at a time: the GPU is the bottleneck, and memory
      return exporting = exporting.then(async () => {
        await flush()
        if (failed.has(id) || signal.aborted) return
        try {
          for (const j of jobs) {
            emit(`Exporting ${photoOf(id)?.fileName ?? 'photo'}`)
            const out = await renderPool.export(id, j.edit, { ...j.settings, run: runId }, seq, undefined, signal)
            if (!out.skipped) state.outputs.push(out.path)
          }
          state.done++; emit()
        } catch (e) { fail(id, e) }
      })
    }

    const phases: RecipeStep[][] = [[]]
    for (const s of steps) if (s.type === 'matchExposure') phases.push([]); else phases[phases.length - 1].push(s)
    for (let i = 0; i < phases.length && !signal.aborted; i++) {
      if (i > 0) { // the whole group is needed here
        const ev = new Map<string, number>()
        await pool(live(), CONCURRENCY, signal, async (id) => {
          emit(`Measuring ${photoOf(id)?.fileName ?? 'photo'}`)
          try { ev.set(id, (await analyze(id)).medianEv + edits.get(id)!.basic.exposure) } catch (e) { fail(id, e) }
        })
        if (signal.aborted) break
        const list = live(), d = matchDeltas(list.map((id) => ev.get(id) ?? NaN))
        list.forEach((id, k) => { if (d[k]) { const e = edits.get(id)!; edits.set(id, { ...e, basic: { ...e.basic, exposure: Math.round(Math.min(5, Math.max(-5, e.basic.exposure + d[k])) * 100) / 100 } }) } })
      }
      const last = i === phases.length - 1
      await pool(live(), CONCURRENCY, signal, async (id) => {
        try {
          // on a long run, start from what the photo looks like now, not from when the recipe was started
          if (i === 0 && Date.now() - loadedAt > 1500) { await useDevelop.getState().flush(); before[id] = (await loadEdits([id]))[id]; edits.set(id, start(id)) }
          for (const s of phases[i]) {
            if (signal.aborted) return
            if (s.type !== 'export') emit(`${WORKING[s.type]} ${photoOf(id)?.fileName ?? 'photo'}`)
            await run(id, s)
          }
        } catch (e) { fail(id, e); return }
        // a cancelled photo is left exactly as it was
        if (last && !signal.aborted) await finish(id)
      })
    }
    await flush()
    await exporting
    state.current = signal.aborted ? 'Stopped' : 'Done'
    emit()
    return { ...state }
  }
  const promise = main()

  let undone: Promise<number> | null = null
  const undo = async () => {
    ctrl.abort()
    await promise.catch(() => {})
    const kept = await restoreEdits(wrote, before, `Undo ${r.name}`)
    const groups = new Map<string, { set: Partial<Meta>; ids: string[] }>()
    for (const [id, m] of metaWrote) {
      const now = photoOf(id), set: Partial<Meta> = {}
      if (!now) continue
      if (metaSet.rating !== undefined && now.rating === m.after.rating) set.rating = m.before.rating
      if (metaSet.label !== undefined && now.label === m.after.label) set.label = m.before.label
      if (metaSet.copyright !== undefined && now.copyright === m.after.copyright) set.copyright = m.before.copyright
      if (metaSet.addKeywords) set.keywords = now.keywords.filter((k) => m.before.keywords.includes(k) || !metaSet.addKeywords!.includes(k))
      const k = JSON.stringify(set), g = groups.get(k)
      g ? g.ids.push(id) : groups.set(k, { set, ids: [id] })
    }
    for (const g of groups.values()) if (Object.keys(g.set).length) useLibrary.getState().upsert(await api.patchPhotos(g.ids, g.set))
    return kept
  }
  return {
    promise, cancel: () => ctrl.abort(),
    // a failed undo can be tried again; a finished one is not repeated over newer work
    undo: () => (undone ??= undo().catch((e) => { undone = null; throw e })),
  }
}
const WORKING: Record<Exclude<RecipeStep['type'], 'export' | 'meta' | 'matchExposure'>, string> & Record<string, string> = {
  preset: 'Editing', settings: 'Editing', crop: 'Cropping', autoTone: 'Correcting light in', autoWb: 'Balancing color in', autoStraighten: 'Leveling', blemish: 'Finding spots in',
}

/** copy the given sections of one edit to many photos (Sync / paste to selection). fromSize: the photo the edit comes from, so a crop keeps its shape */
export async function syncEdits(idsIn: string[], from: EditParams, keys: SectionKey[], fromSize?: PhotoSize): Promise<{ undo(): Promise<number> }> {
  const ids = [...new Set(idsIn)], source = structuredClone(from)
  await useDevelop.getState().flush()
  const before = await loadEdits(ids)
  const next: Edits = {}
  for (const id of ids) { const cur = normalizeEdit(before[id]), e = copyTo(cur, source, keys, fromSize, photoOf(id)); if (!same(e, cur)) next[id] = e }
  await saveEdits(next, 'Sync settings')
  return { undo: () => restoreEdits(next, before, 'Undo sync') }
}

const RATIOS: [number, string][] = [[1, 'square'], [1.25, '5:4'], [4 / 3, '4:3'], [1.5, '3:2'], [1.6, '16:10'], [16 / 9, '16:9'], [2, '2:1'], [65 / 24, '65:24']]
const ratioName = (a: number) => { const w = a >= 1 ? a : 1 / a, n = RATIOS.find(([r]) => Math.abs(r - w) < 0.01)?.[1] ?? `${Math.round(w * 100) / 100}:1`; return a < 1 ? n.split(':').reverse().join(':') : n }
const list = (v: string[]) => (v.length < 2 ? v.join('') : `${v.slice(0, -1).join(', ')} and ${v[v.length - 1]}`)

/** plain-language one-line summary of a step, for the recipe editor. Pass the preset's name for user presets. */
export function describeStep(s: RecipeStep, presetName?: string): string {
  switch (s.type) {
    case 'preset': { const n = presetName ?? BUILTIN_PRESETS.find((p) => p.id === s.presetId)?.name; return `Apply ${n ? `“${n}”` : 'a saved preset'}${s.amount === 100 ? '' : ` at ${Math.round(s.amount)}%`}` }
    case 'settings': { const n = SECTIONS.filter((x) => s.sections.includes(x.key)).map((x) => x.label.toLowerCase()); return n.length ? `Set ${n.length > 3 ? `${n.length} groups of settings` : list(n)}` : 'Set nothing yet' }
    case 'autoTone': return `Correct light automatically${s.strength >= 100 ? '' : `, ${Math.round(s.strength)}% strength`}`
    case 'autoWb': return 'Balance color automatically'
    case 'matchExposure': return 'Match brightness across the group'
    case 'autoStraighten': return 'Level horizons that are clearly tilted'
    case 'blemish': return `Heal ${s.scope === 'skin' ? 'skin blemishes' : s.scope === 'dust' ? 'sensor dust' : 'dust and skin blemishes'}, ${s.sensitivity < 35 ? 'obvious ones only' : s.sensitivity > 65 ? 'including faint ones' : 'medium sensitivity'}`
    case 'crop': return `Crop to ${ratioName(s.aspect)}, centered`
    case 'meta': {
      const v: string[] = []
      if (s.rating !== undefined) v.push(s.rating ? `rate ${s.rating} ${s.rating === 1 ? 'star' : 'stars'}` : 'clear the rating')
      if (s.label !== undefined) v.push(s.label ? `label ${s.label}` : 'clear the label')
      if (s.addKeywords?.length) v.push(`add ${s.addKeywords.length === 1 ? `keyword “${s.addKeywords[0]}”` : `${s.addKeywords.length} keywords`}`)
      if (s.copyright !== undefined) v.push('set copyright')
      const t = list(v); return t ? t[0].toUpperCase() + t.slice(1) : 'Set no metadata yet'
    }
    case 'export': {
      const { format, resize: z, quality, dest, bits } = s.settings
      const size = z.mode === 'none' ? 'full size' : z.mode === 'longEdge' ? `${z.value} px long edge` : z.mode === 'shortEdge' ? `${z.value} px short edge` : z.mode === 'megapixels' ? `${z.value} MP` : `within ${z.value} × ${z.value2 ?? z.value} px`
      const kind = format === 'jpeg' || format === 'webp' ? `${format === 'jpeg' ? 'JPEG' : 'WebP'} at ${quality}%` : `${bits}-bit ${format.toUpperCase()}`
      return `Export ${kind}, ${size}, to ${dest ? dest.split(/[\\/]/).filter(Boolean).at(-1) ?? dest : 'an Exports folder beside each photo'}`
    }
  }
}
