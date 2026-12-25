/** What a recipe would do to one photo, for the preview strip. Uses the recipe runner's own step functions, so the preview matches the result. */
import { api } from '../api/client'
import { applyPreset } from '../presets'
import { applyAutoTone, applySettings, cropTo, freshBase, matchDeltas, straighten, turnedSize } from '../recipes/steps'
import { useLibrary } from '../state/library'
import { normalizeEdit, type EditParams } from '../types/edits'
import type { AnalyzeResult, Recipe, RecipeStep } from '../types/models'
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
const savedEdit = cached<EditParams>(200, async (id) => normalizeEdit((await api.getEdit(id)).edit))

/** matching brightness needs every photo measured; worth it only for a small group */
const MATCH_MAX = 8
/** steps that change the picture but are not in the preview */
export const notShown = (r: Pick<Recipe, 'steps'>, n: number): RecipeStep['type'][] => [...new Set(r.steps.map((s) => s.type))].filter((t) => t === 'blemish' || (t === 'matchExposure' && n > MATCH_MAX))

export async function previewEdit(r: Pick<Recipe, 'steps' | 'base'>, id: string, group: string[], upTo = r.steps.length): Promise<EditParams> {
  const p = useLibrary.getState().photos.get(id)!
  let e = await savedEdit(id, p.thumbRev)
  if (r.base === 'fresh') e = freshBase(e)
  const presets = useStyles.getState().presets
  for (let i = 0; i < upTo; i++) {
    const s = r.steps[i]
    if (s.type === 'preset') { const pr = presets.find((x) => x.id === s.presetId); if (pr) e = applyPreset(e, pr, s.amount) }
    else if (s.type === 'settings') e = applySettings(e, s, p)
    else if (s.type === 'autoTone') e = applyAutoTone(e, (await analyze(id)).tone, s.strength)
    else if (s.type === 'autoWb') { const { wb } = await analyze(id); e = { ...e, wb: { mode: 'auto', temp: Math.round(wb.temp), tint: Math.round(wb.tint) } } }
    else if (s.type === 'autoStraighten') e = straighten(e, (await analyze(id)).straighten, turnedSize(p, e))
    else if (s.type === 'crop') e = cropTo(e, s.aspect, turnedSize(p, e))
    else if (s.type === 'matchExposure' && group.length <= MATCH_MAX) {
      const ev = await Promise.all(group.map(async (g) => (await analyze(g)).medianEv + (await previewEdit(r, g, group, i)).basic.exposure))
      const d = matchDeltas(ev)[group.indexOf(id)]
      if (d) e = { ...e, basic: { ...e.basic, exposure: Math.min(5, Math.max(-5, e.basic.exposure + d)) } }
    }
  }
  return e
}
