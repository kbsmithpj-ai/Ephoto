/** Curve drawing for the editor, sampled from the exact tables the engine uses. */
import { curveTable, lerpTable, parametricTable } from '../engine/math'
import type { CurvePoints, EditParams } from '../types/edits'
/** tone zones of the four region sliders, for hit areas and highlighting */
export const PARAM_REGIONS = { shadows: [0, 0.25], darks: [0.25, 0.5], lights: [0.5, 0.75], highlights: [0.75, 1] } as const
export function evalCurve(p: CurvePoints): (x: number) => number { const t = curveTable(p, 512); return (x) => lerpTable(t, x) }
export function parametricCurve(v: EditParams['curve']['parametric']): (x: number) => number { const t = parametricTable(v, 512); return (x) => lerpTable(t, x) }
