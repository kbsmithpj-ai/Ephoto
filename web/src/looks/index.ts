import type { LookLut } from '../engine/types'
import { buildLut } from './build'
import { composeCube, parseCube } from './cube'
import { DEFINITIONS } from './definitions'

/** Film looks as 33-point 3D LUTs, generated from the numbers in definitions.ts. DOM-free (runs in workers). */
export interface LookMeta { id: string; name: string; group: 'Fujifilm' | 'Black & white' | 'Film stocks' | 'Creative' | 'Base' | 'My LUTs'; description: string; mono: boolean }

/** Show this wherever the looks are listed. */
export const LOOKS_NOTE = 'These looks are Ephoto’s own interpretations, tuned by eye. They are not Fujifilm’s in-camera processing and will not match it exactly. Film simulation names belong to Fujifilm.'

export const LOOK_GROUPS: LookMeta['group'][] = ['Base', 'Fujifilm', 'Black & white', 'Film stocks', 'Creative', 'My LUTs']
/** built-in looks in display order; LUTs added with registerCube are appended */
export const LOOKS: LookMeta[] = DEFINITIONS.map(({ def, ...m }) => ({ ...m, mono: !!def.mono }))

const defs = new Map(DEFINITIONS.map((d) => [d.id, d.def]))
const cache = new Map<string, LookLut>()

/** builds + caches; null when unknown (engine then falls back to 'standard') */
export function getLookLut(id: string): LookLut | null {
  const hit = cache.get(id)
  if (hit) return hit
  const def = defs.get(id)
  if (!def) return null
  const lut = buildLut(def)
  cache.set(id, lut)
  return lut
}

/** parse .cube text and register it under `lut:<id>`. Throws an Error with a plain message if the file is unusable. */
export function registerCube(id: string, name: string, text: string): LookMeta {
  const cube = parseCube(text)
  const key = id.startsWith('lut:') ? id : `lut:${id}`
  const lut = composeCube(cube, getLookLut('standard')!)
  const meta: LookMeta = { id: key, name: name.replace(/\.cube$/i, '').trim() || cube.title || 'Untitled LUT', group: 'My LUTs', description: cube.size3d ? `Your ${cube.size3d}-point LUT, applied after the Standard look` : 'Your tone curve LUT, applied after the Standard look', mono: lut.mono }
  cache.set(key, lut)
  const i = LOOKS.findIndex((l) => l.id === key)
  if (i >= 0) LOOKS[i] = meta; else LOOKS.push(meta)
  return meta
}
export function unregisterCube(id: string): void {
  const key = id.startsWith('lut:') ? id : `lut:${id}`, i = LOOKS.findIndex((l) => l.id === key)
  cache.delete(key)
  if (i >= 0) LOOKS.splice(i, 1)
}
