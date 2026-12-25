/** App-wide session: server connection, jobs (server + client), server settings, undo stack for library actions. */
import { create } from 'zustand'
import { api, type ServerEvent } from '../api/client'
import type { AppConfig, ExportSettings, Job, Photo } from '../types/models'
import { useLibrary } from '../state/library'
import { toast } from '../ui/toast'

export interface UiJob extends Job {
  /** when this window first saw it */
  at: number
  errors?: { name: string; message: string }[]
  /** client-side jobs supply their own cancel */
  cancel?: () => void
  action?: { label: string; run(): void }
}
export interface SavedExportPreset { id: string; name: string; settings: ExportSettings }
/** what we keep in the server's settings table */
export interface Settings {
  defaultCopyright?: string
  autoAdvance?: boolean
  exportPresets?: SavedExportPreset[]
  lastExport?: ExportSettings
  importKeywords?: string[]
  importDest?: string
  cacheLimitGb?: number
}

interface Session {
  connection: 'connecting' | 'online' | 'offline'
  loadError: string | null
  config: AppConfig | null
  settings: Settings
  jobs: UiJob[]
}
export const useSession = create<Session>(() => ({ connection: 'connecting', loadError: null, config: null, settings: {}, jobs: [] }))

// ---------------------------------------------------------------- jobs
const jobDone = new Map<string, (j: Job) => void>()
export function putJob(j: Partial<UiJob> & { id: string }) {
  useSession.setState((s) => {
    const old = s.jobs.find((x) => x.id === j.id)
    const next: UiJob = { kind: '', title: '', done: 0, total: 0, state: 'running', message: '', at: Date.now(), ...old, ...j }
    return { jobs: old ? s.jobs.map((x) => (x.id === j.id ? next : x)) : [next, ...s.jobs].slice(0, 40) }
  })
  const now = useSession.getState().jobs.find((x) => x.id === j.id)
  if (now && now.state !== 'running') { const f = jobDone.get(j.id); if (f) { jobDone.delete(j.id); f(now) } }
}
/** resolves when a server job finishes, whichever way */
export const whenJobEnds = (id: string) => new Promise<Job>((res) => {
  const j = useSession.getState().jobs.find((x) => x.id === id)
  if (j && j.state !== 'running') res(j); else jobDone.set(id, res)
})
export function cancelJob(j: UiJob) {
  if (j.cancel) j.cancel()
  else api.cancelJob(j.id).catch((e) => toast.error('Couldn’t cancel', e))
}
export const clearFinishedJobs = () => useSession.setState((s) => ({ jobs: s.jobs.filter((j) => j.state === 'running') }))

// ---------------------------------------------------------------- settings
export const showFolder = (path: string) => void api.revealPath(path).catch((e) => toast.error('Couldn’t open the folder', e))
export async function saveSettings(patch: Partial<Settings>) {
  const before = useSession.getState().settings
  useSession.setState({ settings: { ...before, ...patch } })
  try { await api.saveSettings(patch as Record<string, unknown>) } catch (e) {
    useSession.setState({ settings: before }); toast.error('Couldn’t save that setting', e)
  }
}
export async function refreshConfig() {
  const config = await api.config()
  useSession.setState({ config, settings: (config.settings ?? {}) as Settings })
}

// ---------------------------------------------------------------- undo (library-level actions: metadata, recipes, sync)
/** run may resolve to the number of photos it left alone because they were changed since */
interface UndoItem { label: string; run(): Promise<number | void> | void }
const undoStack: UndoItem[] = []
/** returns a function that undoes exactly this item, once */
export function pushUndo(label: string, run: UndoItem['run']) {
  const item = { label, run }
  undoStack.push(item); if (undoStack.length > 50) undoStack.shift()
  return () => { const i = undoStack.indexOf(item); if (i >= 0) { undoStack.splice(i, 1); void exec(item) } }
}
async function exec(item: UndoItem) {
  try { const kept = await item.run(); toast.show(`Undid ${item.label}`, kept ? `${kept} ${kept === 1 ? 'photo was' : 'photos were'} edited since and kept as ${kept === 1 ? 'it is' : 'they are'}.` : undefined) } catch (e) { toast.error(`Couldn’t undo ${item.label}`, e) }
}
export function undoLast() { const i = undoStack.pop(); if (i) void exec(i); else toast.show('Nothing to undo') }

// ---------------------------------------------------------------- connection
let closeEvents: (() => void) | null = null
/** what the event said, and what the library held at that moment */
let pending: [Photo, Photo | undefined][] = []
let gone: string[] = []
let flushTimer: ReturnType<typeof setTimeout> | undefined
/** an import streams hundreds of photo events; fold them into a few store updates */
const flush = () => {
  flushTimer = undefined
  const p = pending, g = gone, { photos, upsert, drop } = useLibrary.getState(); pending = []; gone = []
  // a photo rated, edited or removed since is newer than its event
  upsert(p.filter(([e, was]) => photos.get(e.id) === was).map(([e]) => e))
  if (g.length) drop(g)
}
function onEvent(e: ServerEvent) {
  if (e.type === 'job') putJob(e.job)
  else {
    if (e.type === 'photos') for (const p of e.photos) pending.push([p, useLibrary.getState().photos.get(p.id)]); else gone.push(...e.ids)
    flushTimer ??= setTimeout(flush, 150)
  }
}

let misses = 0
async function connect() {
  await Promise.all([useLibrary.getState().load(), refreshConfig().catch((e) => console.warn('settings not loaded', e))])
  closeEvents?.(); closeEvents = api.events(onEvent)
  misses = 0
  useSession.setState({ connection: 'online', loadError: null })
  api.jobs().then((js) => {
    js.filter((j) => j.state === 'running').forEach(putJob)
    // a server that was started again knows nothing of the jobs it had (jobs with their own cancel run in this window)
    for (const { id, state, cancel } of useSession.getState().jobs) if (state === 'running' && !cancel && !js.some((j) => j.id === id)) putJob({ id, state: 'cancelled', message: 'Ephoto stopped before this was finished.' })
  }).catch(() => {})
}
let trying = false
export async function tryConnect() {
  if (trying) return
  trying = true
  try { await connect() } catch (e) { useSession.setState({ connection: 'offline', loadError: (e as Error).message }) } finally { trying = false }
}
/** EventSource gives up silently when a proxy or a restarted server answers badly, so ask the server directly. */
export function startSession() {
  void tryConnect()
  // decode the photo someone stops at, so that Develop opens it at once
  let ahead: ReturnType<typeof setTimeout> | undefined
  useLibrary.subscribe((s, old) => {
    if (s.activeId === old.activeId || s.view === 'develop') return
    clearTimeout(ahead)
    const id = s.activeId
    if (id) ahead = setTimeout(() => void api.prefetch([id]).catch(() => {}), 250)
  })
  setInterval(async () => {
    const { connection } = useSession.getState()
    if (connection === 'offline') return void tryConnect()
    if (connection !== 'online') return
    try {
      const js = await api.jobs()
      misses = 0
      // pick up anything a dropped event stream missed
      for (const j of js) { const old = useSession.getState().jobs.find((x) => x.id === j.id); if (old && old.state === 'running' && (old.state !== j.state || old.done !== j.done)) putJob(j) }
    } catch { if (++misses >= 2) { closeEvents?.(); closeEvents = null; useSession.setState({ connection: 'offline' }) } }
  }, 2500)
}
