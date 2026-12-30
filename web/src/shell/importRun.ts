/** Starting imports, dropped-file uploads, and what happens once the photos are in. */
import { api } from '../api/client'
import { applyPresetTo, nPhotos, runRecipeJob, useStyles } from '../batch/run'
import { gridNav } from '../library/Grid'
import { lib } from '../state/library'
import { uid } from '../types/edits'
import { EMPTY_FILTER, type Photo } from '../types/models'
import { listen } from '../ui/kit'
import { toast } from '../ui/toast'
import { useDialogs } from './dialogs'
import { putJob, useSession, whenJobEnds, type Failure } from './session'

export interface ImportOptions { paths: string[]; recursive: boolean; mode: 'add' | 'copy'; dest?: string; /** a new or existing folder inside dest, instead of one for each day */ folder?: string; keywords?: string[]; copyright?: string; /** 'recipe:<id>' | 'preset:<id>' | '' */ then?: string }

const said = (e: Failure) => (e.message.includes(e.name) ? e.message : `${e.name}: ${e.message}`)

async function applyAfter(then: string | undefined, ids: string[]) {
  if (!then || !ids.length) return
  const [kind, ...rest] = then.split(':'), id = rest.join(':'), st = useStyles.getState()
  if (kind === 'recipe') { const r = st.recipes.find((x) => x.id === id); if (r) await runRecipeJob(r, ids) }
  else { const p = st.presets.find((x) => x.id === id); if (p) await applyPresetTo(p, ids) }
}
const showLast = () => { const s = lib(); s.setSource({ kind: 'lastImport' }); if (s.view !== 'develop') s.setView('grid') }

/** put these photos on screen, selected; Develop opens the first. A filter or folder that would hide them gives way. */
export function showPhotos(ids: string[]) {
  const s = lib(), hidden = () => { const v = new Set(lib().visible); return ids.some((id) => !v.has(id)) }
  s.setSource({ kind: 'lastImport' })
  if (hidden()) s.setFilter(EMPTY_FILTER)
  if (hidden()) s.setSource({ kind: 'all' }) // some were here from before
  const chosen = new Set(ids)
  gridNav.reveal(ids, lib().visible.find((id) => chosen.has(id)))
  if (s.view !== 'develop') s.setView('grid')
}

export async function startImport(o: ImportOptions): Promise<void> {
  const first = !lib().photos.size, { then, ...what } = o
  const job = await api.importPaths(what)
  putJob(job)
  void (async () => {
    const j = await whenJobEnds(job.id)
    await new Promise((r) => setTimeout(r, 300)) // the last photos arrive just after
    const added = [...lib().photos.values()].filter((p) => !!j.importId && p.importId === j.importId) // other imports may be running
    if (j.state === 'error') return void toast.error('The import stopped', j.message)
    if (added.length && !first) toast.success(`${nPhotos(added.length)} added`, /^Added [\d,]+ photos?\.$/.test(j.message) ? undefined : j.message, { label: 'Show them', run: showLast })
    else if (!added.length) toast.show('No new photos', j.message)
    await applyAfter(then, added.map((p) => p.id))
  })()
}

/** files dropped from the desktop: they are copied into Ephoto's Uploads folder, or a folder in it, since a browser can't reveal where they came from */
export async function uploadFiles(dropped: File[], folder = '') {
  const { files, paired } = withoutPairs(dropped)
  // someone who has gone on working while the files copy is not pulled away from it
  let busy = false
  const stopWatching = listen(window, { pointerdown() { busy = true }, keydown(e) { if (!['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) busy = true } }, { capture: true })
  const id = 'upload-' + uid(), importId = uid()
  let stop = false, done = 0, i = 0
  const errors: Failure[] = [], got = new Map<string, Photo>()
  putJob({ id, kind: 'upload', title: `Adding ${nPhotos(files.length)}`, total: files.length, cancel: () => { stop = true } })
  const worker = async () => {
    while (!stop && i < files.length) {
      const f = files[i++]
      try { const p = await api.upload(f, importId, folder); got.set(p.id, p); lib().upsert([p]) } catch (e) { errors.push({ name: f.name, message: (e as Error).message }) }
      putJob({ id, done: ++done, message: f.name, errors: [...errors] })
    }
  }
  await Promise.all([worker(), worker()])
  stopWatching()
  // a photo the library already had comes back as it was, with the import it came from
  const ids = [...got.keys()], fresh = [...got.values()].filter((p) => p.importId === importId), old = ids.length - fresh.length
  const already = old ? `${nPhotos(old)} ${old === 1 ? 'was' : 'were'} here already.` : ''
  putJob({ id, state: stop ? 'cancelled' : errors.length && !ids.length ? 'error' : 'done', cancel: undefined, message: `${nPhotos(fresh.length)} added${old ? `, ${old} here already` : ''}${errors.length ? `, ${errors.length} couldn’t be read` : ''}` })
  if (ids.length) {
    const show = !busy && !useDialogs.getState().open
    if (show) showPhotos(ids)
    const pairs = paired ? `${paired} camera ${paired === 1 ? 'JPEG was' : 'JPEGs were'} left out because the RAW ${paired === 1 ? 'photo is' : 'photos are'} here.` : ''
    const action = show ? undefined : { label: ids.length === 1 ? 'Show it' : 'Show them', run: () => showPhotos(ids.filter((id) => lib().photos.has(id))) }
    if (fresh.length) toast.success(`${nPhotos(fresh.length)} added`, (errors.length ? said(errors[0]) : [already, pairs].filter(Boolean).join(' ')) || undefined, action)
    else toast.show(old === 1 ? 'That photo is here already' : 'Those photos are here already', errors.length ? said(errors[0]) : undefined, action)
    const cr = useSession.getState().settings.defaultCopyright
    const bare = fresh.filter((p) => !p.copyright).map((p) => p.id)
    if (cr && bare.length) void lib().setMeta({ copyright: cr }, bare)
  } else if (errors.length) toast.error('Those files couldn’t be added', said(errors[0]))
}

const folderOf = new WeakMap<File, string>()
const RAW = /\.(raf|dng|nef|cr2|cr3|arw|orf|rw2|pef|srw)$/i, CAMERA_JPEG = /\.(jpe?g|heic|heif|hif)$/i
/** RAW+JPEG shots become one photo, the RAW, as in the Import dialog */
export function withoutPairs(files: File[]): { files: File[]; paired: number } {
  const key = (f: File) => `${folderOf.get(f) ?? ''}/${f.name.replace(/\.[^.]+$/, '').toLowerCase()}`
  const raws = new Set(files.filter((f) => RAW.test(f.name)).map(key)), keep = files.filter((f) => !(CAMERA_JPEG.test(f.name) && raws.has(key(f))))
  return { files: keep, paired: files.length - keep.length }
}
/** the name of the dropped folder, when everything came in one */
export function droppedFolder(files: File[]): string {
  const tops = new Set(files.map((f) => folderOf.get(f)?.split('/')[1] ?? ''))
  return tops.size === 1 ? [...tops][0] : ''
}
/** files + everything inside dropped folders */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const out: File[] = [], entries: FileSystemEntry[] = [], given = new Map<FileSystemEntry, File>()
  for (const i of [...dt.items]) {
    const e = i.webkitGetAsEntry?.(), f = e?.isFile ? i.getAsFile?.() : null
    if (e) entries.push(e)
    if (e && f) given.set(e, f) // Safari can't open the entry of a file that isn't on the disk
  }
  if (!entries.length) return [...dt.files]
  const walk = async (e: FileSystemEntry): Promise<void> => {
    if (e.name.startsWith('.')) return
    if (e.isFile) { const f = given.get(e) ?? await new Promise<File>((ok, no) => (e as FileSystemFileEntry).file(ok, no)); folderOf.set(f, e.fullPath.slice(0, -e.name.length)); out.push(f); return }
    const r = (e as FileSystemDirectoryEntry).createReader()
    for (;;) { const part = await new Promise<FileSystemEntry[]>((ok, no) => r.readEntries(ok, no)); if (!part.length) break; for (const c of part) await tryWalk(c) }
  }
  const tryWalk = (e: FileSystemEntry) => walk(e).catch(() => {}) // one unreadable file must not hide the rest of its folder
  for (const e of entries) await tryWalk(e)
  // a folder brings its sidecars and videos along; a file dropped by hand is always tried, so its error is explained
  const direct = new Set(entries.filter((e) => e.isFile).map((e) => e.name))
  return out.filter((f) => direct.has(f.name) || [RAW, CAMERA_JPEG, /\.(tiff?|png|webp)$/i].some((x) => x.test(f.name)))
}
