/** Curve drawing for the editor, sampled from the exact tables the engine uses. */
import { curveTable, lerpTable, parametricTable } from '../engine/math'
import type { CurvePoints, EditParams } from '../types/edits'
/** tone zones of the four region sliders, for hit areas and highlighting */
export const PARAM_REGIONS = { shadows: [0, 0.25], darks: [0.25, 0.5], lights: [0.5, 0.75], highlights: [0.75, 1] } as const
const reader = (t: Float32Array) => (x: number) => lerpTable(t, x)
export const evalCurve = (p: CurvePoints) => reader(curveTable(p, 512))
export const parametricCurve = (v: EditParams['curve']['parametric']) => reader(parametricTable(v, 512))
export type Region = keyof typeof PARAM_REGIONS
export const regionAt = (x: number) => (Object.keys(PARAM_REGIONS) as Region[]).find((k) => x <= PARAM_REGIONS[k][1]) ?? 'highlights'
/** how light a pixel is on the curve, 0..1 */
export const luma = (rgb: number[]) => (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255
