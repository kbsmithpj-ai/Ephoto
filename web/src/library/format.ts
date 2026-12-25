import { LOOKS } from '../looks'
import type { Photo } from '../types/models'

export const capital = (s: string) => s[0].toUpperCase() + s.slice(1)
/** 'classic-chrome' -> 'Classic Chrome' */
export const lookName = (id: string | null) => (id ? LOOKS.find((l) => l.id === id)?.name ?? id.split('-').map((w) => (w.length <= 2 ? w.toUpperCase() : capital(w))).join(' ') : '')
/** 1 star, 2 stars */
export const counted = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`
/** how often each value occurs */
export function tally(values: Iterable<string>) {
  const n = new Map<string, number>()
  for (const v of values) n.set(v, (n.get(v) ?? 0) + 1)
  return n
}
/** what was typed between the commas */
export const words = (text: string) => text.split(',').map((w) => w.trim()).filter(Boolean)
export const stem = (f: string) => f.replace(/\.[^.]+$/, '')
export function fmtDate(iso: string | null, withTime = true): string {
  if (!iso) return ''
  const d = new Date(iso); if (Number.isNaN(+d)) return iso
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', ...(withTime && { hour: 'numeric', minute: '2-digit' }) })
}
export const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`)
/** shutter and aperture */
export const speed = (p: Photo) => [p.shutter && `${p.shutter} s`, p.aperture && `f/${p.aperture}`]
export const exposure = (p: Photo) => [...speed(p), p.iso && `ISO ${p.iso}`, p.focal && `${Math.round(p.focal)} mm`].filter(Boolean).join('  ')
export const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
