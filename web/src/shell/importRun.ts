/** Starting imports, dropped-file uploads, and what happens once the photos are in. */
import { api } from '../api/client'
import { applyPresetTo, nPhotos, runRecipeJob, useStyles } from '../batch/run'
import { useLibrary } from '../state/library'
import { uid } from '../types/edits'
import type { Photo } from '../types/models'
import { toast } from '../ui/toast'
import { putJob, useSession, whenJobEnds } from './session'

export interface ImportOptions { paths: string[]; recursive: boolean; mode: 'add' | 'copy'; dest?: string; keywords?: string[]; copyright?: string; /** 'recipe:<id>' | 'preset:<id>' | '' */ then?: string }

const importIds = () => { const s = new Set<string>(); for (const p of useLibrary.getState().photos.values()) s.add(p.importId); return s }
const uploads = new Set<string>()
const said = (e: { name: string; message: string }) => (e.message.includes(e.name) ? e.message : `${e.name}: ${e.message}`)

async function applyAfter(then: string | undefined, ids: string[]) {
  if (!then || !ids.length) return
  const [kind, ...rest] = then.split(':'), id = rest.join(':'), st = useStyles.getState()
  if (kind === 'recipe') { const r = st.recipes.find((x) => x.id === id); if (r) await runRecipeJob(r, ids) }
  else { const p = st.presets.find((x) => x.id === id); if (p) await applyPresetTo(p, ids) }
}
const showLast = () => { const s = useLibrary.getState(); s.setSource({ kind: 'lastImport' }); if (s.view !== 'develop') s.setView('grid') }

export async function startImport(o: ImportOptions): Promise<void> {
  const before = importIds(), first = !useLibrary.getState().photos.size
  const job = await api.importPaths({ paths: o.paths, recursive: o.recursive, mode: o.mode, dest: o.dest, keywords: o.keywords, copyright: o.copyright })
  putJob(job)
  void (async () => {
    const j = await whenJobEnds(job.id)
    await new Promise((r) => setTimeout(r, 300)) // the last photos arrive just after
    const added = [...useLibrary.getState().photos.values()].filter((p) => !before.has(p.importId) && !uploads.has(p.importId))
    if (j.state === 'error') return void toast.error('The import stopped', j.message)
    if (added.length && !first) toast.success(`${nPhotos(added.length)} added`, /^Added [\d,]+ photos?\.$/.test(j.message) ? undefined : j.message, { label: 'Show them', run: showLast })
    else if (!added.length) toast.show('No new photos', j.message)
    await applyAfter(o.then, added.map((p) => p.id))
  })()
}

/** files dropped from the desktop: they are copied into Ephoto's Uploads folder, since a browser can't reveal where they came from */
export async function uploadFiles(files: File[]) {
  const id = 'upload-' + uid(), importId = uid()
  uploads.add(importId)
  let stop = false, done = 0, i = 0
  const errors: { name: string; message: string }[] = [], got: Photo[] = []
  const title = `Adding ${nPhotos(files.length)}`
  putJob({ id, kind: 'upload', title, total: files.length, cancel: () => { stop = true } })
  const worker = async () => {
    while (!stop && i < files.length) {
      const f = files[i++]
      try { const p = await api.upload(f, importId); got.push(p); useLibrary.getState().upsert([p]) } catch (e) { errors.push({ name: f.name, message: (e as Error).message }) }
      putJob({ id, done: ++done, message: f.name, errors: [...errors] })
    }
  }
  await Promise.all([worker(), worker()])
  putJob({ id, state: stop ? 'cancelled' : errors.length && !got.length ? 'error' : 'done', cancel: undefined, message: `${nPhotos(got.length)} added${errors.length ? `, ${errors.length} couldn’t be read` : ''}` })
  if (got.length) {
    const s = useLibrary.getState(), all = s.source.kind === 'all'
    toast.success(`${nPhotos(got.length)} added`, errors.length ? said(errors[0]) : undefined, all ? undefined : { label: 'Show them', run: showLast })
    const cr = useSession.getState().settings.defaultCopyright
    const bare = got.filter((p) => !p.copyright).map((p) => p.id)
    if (cr && bare.length) void s.setMeta({ copyright: cr }, bare)
  } else if (errors.length) toast.error('Those files couldn’t be added', said(errors[0]))
}

/** files + everything inside dropped folders */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const out: File[] = [], entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e)
  if (!entries.length) return [...dt.files]
  const walk = async (e: FileSystemEntry): Promise<void> => {
    if (e.name.startsWith('.')) return
    if (e.isFile) { out.push(await new Promise<File>((ok, no) => (e as FileSystemFileEntry).file(ok, no))); return }
    const r = (e as FileSystemDirectoryEntry).createReader()
    for (;;) { const part = await new Promise<FileSystemEntry[]>((ok, no) => r.readEntries(ok, no)); if (!part.length) break; for (const c of part) await walk(c) }
  }
  for (const e of entries) await walk(e).catch(() => {})
  // a folder brings its sidecars and videos along; a file dropped by hand is always tried, so its error is explained
  const direct = new Set(entries.filter((e) => e.isFile).map((e) => e.name))
  return out.filter((f) => direct.has(f.name) || /\.(raf|dng|nef|cr2|cr3|arw|orf|rw2|pef|srw|jpe?g|tiff?|png|webp|heic|heif|hif)$/i.test(f.name))
}
