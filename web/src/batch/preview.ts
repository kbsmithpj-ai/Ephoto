/** What a recipe would do to one photo, for the preview strip. Uses the recipe runner's own step functions, so the preview matches the result. */
import { api } from '../api/client'
import { applyStep, freshBase, matchDeltas } from '../recipes/steps'
import { useLibrary } from '../state/library'
import { normalizeEdit, type EditParams } from '../types/edits'
import type { AnalyzeResult, PhotoInfo, Recipe, RecipeStep } from '../types/models'
import { useStyles } from './run'

function cached<T>(max: number, load: (id: string) => Promise<T>) {
  const m = new Map<string, Promise<T>>()
  return (id: string, rev = 0): Promise<T> => {
    const k = `${id}:${rev}`; let v = m.get(k)
    if (!v) { v = load(id); m.set(k, v); v.catch(() => m.delete(k)); if (m.size > max) m.delete(m.keys().next().value!) }
    return v
  }
}
const analyze = cached<AnalyzeResult>(200, (id) => api.analyze(id))
const info = cached<PhotoInfo>(200, (id) => api.info(id))
const savedEdit = cached<EditParams>(200, async (id) => normalizeEdit((await api.getEdit(id)).edit))

/** matching brightness needs every photo measured; worth it only for a small group */
const MATCH_MAX = 8
/** steps that change the picture but are not in the preview */
export const notShown = (r: Pick<Recipe, 'steps'>, n: number): RecipeStep['type'][] => [...new Set(r.steps.map((s) => s.type))].filter((t) => t === 'blemish' || (t === 'matchExposure' && n > MATCH_MAX))

export async function previewEdit(r: Pick<Recipe, 'steps' | 'base'>, id: string, group: string[], upTo = r.steps.length): Promise<EditParams> {
  const p = useLibrary.getState().photos.get(id)!
  let e = await savedEdit(id, p.thumbRev)
  if (r.base === 'fresh') e = freshBase(e)
  const { presets } = useStyles.getState(), by = { size: () => p, preset: (x: string) => presets.find((q) => q.id === x), analyze: () => analyze(id), info: () => info(id) }
  for (let i = 0; i < upTo; i++) {
    const s = r.steps[i]
    if (s.type !== 'matchExposure') e = await applyStep(e, s, p, by)
    else if (group.length <= MATCH_MAX) {
      const ev = await Promise.all(group.map(async (g) => (await analyze(g)).medianEv + (await previewEdit(r, g, group, i)).basic.exposure))
      const d = matchDeltas(ev)[group.indexOf(id)]
      if (d) e = { ...e, basic: { ...e.basic, exposure: Math.min(5, Math.max(-5, e.basic.exposure + d)) } }
    }
  }
  return e
}
