/** Renders photos one after another in the background worker and lets the server write them. */
import { api } from '../api/client'
import { nameOf, nPhotos } from '../batch/run'
import { renderPool } from '../services/renderPool'
import { useDevelop } from '../state/develop'
import { normalizeEdit, uid } from '../types/edits'
import type { ExportSettings, Photo } from '../types/models'
import { DEFAULT_EXPORT } from '../types/models'
import { toast } from '../ui/toast'
import { putJob } from './session'

export const BUILTIN_EXPORTS: { id: string; name: string; note: string; settings: ExportSettings }[] = [
  { id: 'full', name: 'Full-size JPEG', note: 'Every pixel, sRGB', settings: { ...DEFAULT_EXPORT } },
  { id: 'web', name: 'Web 2048', note: '2048 px long edge', settings: { ...DEFAULT_EXPORT, quality: 85, resize: { mode: 'longEdge', value: 2048, noUpscale: true }, naming: '{name}-2048', stripGps: true } },
  { id: 'insta', name: 'Instagram 1080', note: 'Fits 1080 × 1350', settings: { ...DEFAULT_EXPORT, quality: 90, resize: { mode: 'fit', value: 1080, value2: 1350, noUpscale: true }, naming: '{name}-insta', stripGps: true } },
  { id: 'print', name: 'Print TIFF 16-bit', note: 'Adobe RGB, no resizing', settings: { ...DEFAULT_EXPORT, format: 'tiff', bits: 16, colorSpace: 'adobe-rgb', sharpen: 'print-matte', naming: '{name}-print' } },
]

export async function runExport(ids: string[], settings: ExportSettings) {
  const id = 'export-' + uid(), title = `Exporting ${nPhotos(ids.length)}`, ac = new AbortController()
  putJob({ id, kind: 'export', title, total: ids.length, cancel: () => ac.abort() })
  await useDevelop.getState().flush()
  const errors: { name: string; message: string }[] = []
  let out: string | null = null, written = 0, skipped = 0
  for (let i = 0; i < ids.length && !ac.signal.aborted; i += 1) {
    const name = nameOf(ids[i])
    putJob({ id, done: i, message: name })
    try {
      const { edit } = await api.getEdit(ids[i])
      const r = await renderPool.export(ids[i], normalizeEdit(edit), { ...settings, run: id }, i + 1, (f) => putJob({ id, done: i + Math.min(0.99, Math.max(0, f)), message: name }), ac.signal)
      if (r.skipped) skipped++; else written++
      out = r.path
    } catch (e) {
      if (ac.signal.aborted) break
      errors.push({ name, message: (e as Error).message })
      putJob({ id, errors: [...errors] })
    }
  }
  const stopped = ac.signal.aborted, show = out ? { label: 'Show in folder', run: () => void api.revealPath(out!).catch((e) => toast.error('Couldn’t open the folder', (e as Error).message)) } : undefined
  const parts = [`${nPhotos(written)} exported`, skipped && `${skipped} already there`, errors.length && `${errors.length} failed`].filter(Boolean).join(', ')
  putJob({ id, title: stopped ? 'Export stopped' : `Export of ${nPhotos(ids.length)}`, done: written + skipped + errors.length, state: stopped ? 'cancelled' : errors.length && !written && !skipped ? 'error' : 'done', message: parts, errors, cancel: undefined, action: show })
  if (stopped) toast.show('Export stopped', parts, show)
  else if (errors.length && !written) toast.error('Nothing was exported', `${errors[0].name}: ${errors[0].message}`)
  else toast.success(parts, errors.length ? `${errors[0].name}: ${errors[0].message}` : undefined, show)
}

const pad = (n: number, w: number) => String(n).padStart(w, '0')
/** what the file will be called; mirrors the server's naming tokens for the preview line */
export function previewName(p: Photo, s: ExportSettings, seq = 1): string {
  const stem = p.fileName.replace(/\.[^.]+$/, '')
  let n = (s.naming || '{name}').replace(/\{(\w+)\}/g, (all, k) => ({ name: stem, seq: pad(seq, 3), date: (p.takenAt ?? '').slice(0, 10), camera: p.camera ?? '', rating: String(p.rating) } as Record<string, string>)[k] ?? all)
  // an empty token must not leave doubled or trailing dashes, same rule as the server
  if ((!p.takenAt && /\{date\}/i.test(s.naming)) || (!p.camera && /\{camera\}/i.test(s.naming))) n = n.replace(/([-_ ])[-_ ]*\1/g, '$1').replace(/^[-_ ]+|[-_ ]+$/g, '')
  return `${n.replace(/[\\/:*?"<>|]/g, '-').trim() || stem}.${{ jpeg: 'jpg', tiff: 'tif', png: 'png', webp: 'webp' }[s.format]}`
}
/** output size for a photo, after crop and resizing */
export function outputSize(p: Photo, r: ExportSettings['resize']): [number, number] {
  const a = p.aspect || p.width / p.height
  let w = p.width, h = p.height
  if (Math.abs(a - w / h) > 0.01) { if (a > w / h) h = w / a; else w = h * a }
  let k = 1
  if (r.mode === 'longEdge') k = r.value / Math.max(w, h); else if (r.mode === 'shortEdge') k = r.value / Math.min(w, h)
  else if (r.mode === 'megapixels') k = Math.sqrt((r.value * 1e6) / (w * h)); else if (r.mode === 'fit') k = Math.min(r.value / w, (r.value2 ?? r.value) / h)
  if (r.noUpscale) k = Math.min(1, k)
  return [Math.round(w * k), Math.round(h * k)]
}
