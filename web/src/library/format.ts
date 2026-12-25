import { LOOKS } from '../looks'
import type { Photo } from '../types/models'

const names = new Map<string, string>()
const title = (id: string) => id.split('-').map((w) => (w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(' ')
/** 'classic-chrome' -> 'Classic Chrome' */
export function lookName(id: string | null): string {
  if (!id) return ''
  if (!names.size) for (const l of LOOKS) names.set(l.id, l.name)
  return names.get(id) ?? title(id)
}
export const stem = (f: string) => f.replace(/\.[^.]+$/, '')
export function fmtDate(iso: string | null, withTime = true): string {
  if (!iso) return ''
  const d = new Date(iso); if (Number.isNaN(+d)) return iso
  return d.toLocaleString(undefined, withTime ? { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } : { year: 'numeric', month: 'short', day: 'numeric' })
}
export const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`)
export const exposure = (p: Photo) => [p.shutter && `${p.shutter} s`, p.aperture && `f/${p.aperture}`, p.iso && `ISO ${p.iso}`, p.focal && `${Math.round(p.focal)} mm`].filter(Boolean).join('  ')
export const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
