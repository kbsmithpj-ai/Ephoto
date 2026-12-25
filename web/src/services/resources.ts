/** Things an edit refers to that live on the server: heal patches, AI masks, user LUTs. Shared by the editor and the background renderer. DOM-free. */
import { api } from '../api/client'
import { aiMaskKey } from '../engine/types'
import { getLookLut, registerCube } from '../looks'
import type { AiMaskKind, EditParams, HealOp } from '../types/edits'

/** user LUT ids the edit needs that are not registered in this thread yet */
export const missingLook = (id: string): string | null => (id.startsWith('lut:') && !getLookLut(id) ? id : null)
const loading = new Map<string, Promise<void>>()
export function ensureLook(id: string): Promise<void> {
  const lut = missingLook(id)
  if (!lut) return Promise.resolve()
  let p = loading.get(lut)
  if (!p) loading.set(lut, (p = api.lut(lut.slice(4)).then((text) => { registerCube(lut, lut.slice(4), text) }).finally(() => loading.delete(lut))))
  return p
}

export const activeHeals = (e: EditParams): HealOp[] => (Array.isArray(e.heals) ? e.heals.filter((h) => h.enabled !== false) : [])

export interface AiNeed { key: string; kind: AiMaskKind; point?: [number, number] }
export function aiNeeds(e: EditParams): AiNeed[] {
  const out = new Map<string, AiNeed>()
  for (const m of e.masks ?? []) for (const c of m.components ?? []) if (c.shape.type === 'ai') { const key = aiMaskKey(c.shape.kind, c.shape.point); out.set(key, { key, kind: c.shape.kind, point: c.shape.point }) }
  return [...out.values()]
}
export const isAbort = (e: unknown): boolean => (e as Error)?.name === 'AbortError'
