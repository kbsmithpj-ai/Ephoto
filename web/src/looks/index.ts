import type { LookLut } from '../engine/types'
/** STUB - implemented by the looks workstream; keep these exports. DOM-free (runs in workers). */
export interface LookMeta { id: string; name: string; group: 'Fujifilm' | 'Black & white' | 'Film stocks' | 'Creative' | 'Base' | 'My LUTs'; description: string; mono: boolean }
export const LOOKS: LookMeta[] = [{ id: 'standard', name: 'Standard', group: 'Base', description: 'Neutral colour with a gentle contrast curve', mono: false }]
/** builds + caches; null when unknown (engine then falls back to 'standard') */
export function getLookLut(_id: string): LookLut | null { return null }
/** parse .cube text and register it under `lut:<id>` */
export function registerCube(_id: string, _name: string, _text: string): LookMeta { throw new Error('not implemented') }
