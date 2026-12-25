import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { fmtBytes } from '../library/format'
import type { ModelAddon } from '../types/models'
import { Button, Dialog, Progress, TextField, Toggle } from '../ui/kit'
import { toast } from '../ui/toast'
import { cancelJob, putJob, refreshConfig, saveSettings, useSession, whenJobEnds } from './session'
import { joinPath } from './FolderBrowser'

const HELPS: Record<ModelAddon['purpose'], string> = { subject: 'Cleaner subject masks, especially around hair and fine edges.', object: 'Select an object in Develop by clicking on it.', inpaint: 'Erases large objects and rebuilds what was behind them.', face: 'Finds faces for portrait retouching.' }
/** which job belongs to which add-on, so progress survives closing and reopening Settings */
const jobOf = new Map<string, string>()

function Addon({ m, reload }: { m: ModelAddon; reload(): Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const job = useSession((s) => s.jobs.find((j) => j.kind === 'model' && j.state === 'running' && (j.id === jobOf.get(m.name) || j.title.includes(m.title))))
  const running = !!job || m.downloading
  // the list was read while a download was under way: read it again when that download ends
  useEffect(() => { if (!job) return; return () => { void reload() } }, [job?.id])
  const download = async () => {
    setBusy(true)
    try {
      const j = await api.downloadModel(m.name)
      jobOf.set(m.name, j.id); putJob(j); setBusy(false)
      const end = await whenJobEnds(j.id)
      if (end.state === 'done') toast.success(`${m.title} is ready`); else if (end.state === 'error') toast.error(`${m.title} wasn’t downloaded`, end.message || 'Check your internet connection and try again.')
    } catch (e) { toast.error(`${m.title} wasn’t downloaded`, (e as Error).message) }
    setBusy(false); await reload(); void refreshConfig().catch(() => {})
  }
  const remove = async () => {
    setBusy(true)
    try { await api.removeModel(m.name); toast.success(`${m.title} removed`, `${fmtBytes(m.bytes)} freed.`) } catch (e) { toast.error(`${m.title} wasn’t removed`, (e as Error).message) }
    setBusy(false); await reload(); void refreshConfig().catch(() => {})
  }
  return <div className="where"><div><b>{m.title}</b><p>{HELPS[m.purpose]}</p>
    {running ? <><Progress value={job?.total ? job.done / job.total : null} label={`Downloading ${m.title}`} /><p className="num">{job?.total ? `${fmtBytes(job.done)} of ${fmtBytes(job.total)}` : 'Downloading'}</p></> : <p className="num">{fmtBytes(m.bytes)}{m.installed ? ', installed' : ''}</p>}</div>
    {running ? <Button size="sm" disabled={!job} aria-label={`Cancel downloading ${m.title}`} onClick={() => job && cancelJob(job)}>Cancel</Button>
      : m.installed ? <Button size="sm" disabled={busy} aria-label={`Remove ${m.title}`} onClick={() => void remove()}>Remove</Button>
      : <Button size="sm" disabled={busy} aria-label={`Download ${m.title}, ${fmtBytes(m.bytes)}`} onClick={() => void download()}>Download</Button>}</div>
}
function Addons() {
  const [list, setList] = useState<ModelAddon[] | null>(null), [failed, setFailed] = useState('')
  const reload = () => api.models().then((l) => { setList(l.filter((m) => !m.bundled)); setFailed('') }).catch((e) => setFailed((e as Error).message))
  useEffect(() => { void reload() }, [])
  if (list && !list.length) return null
  return <section><h3>Add-ons</h3>
    <p className="hint0">Optional downloads. Once installed they run on this computer, and your photos are never sent anywhere.</p>
    {failed ? <p className="hint0">The list of add-ons couldn’t be read: {failed} <Button size="sm" onClick={() => void reload()}>Try again</Button></p> : list?.map((m) => <Addon key={m.name} m={m} reload={reload} />)}</section>
}

export function SettingsDialog({ onClose }: { onClose(): void }) {
  const cfg = useSession((s) => s.config), settings = useSession((s) => s.settings)
  const [copy, setCopy] = useState(settings.defaultCopyright ?? ''), [busy, setBusy] = useState(false)
  useEffect(() => { void refreshConfig().catch(() => {}) }, [])
  const saveCopy = () => { if (copy.trim() !== (settings.defaultCopyright ?? '')) void saveSettings({ defaultCopyright: copy.trim() }) }
  const close = () => { saveCopy(); onClose() }
  const clear = async () => {
    const was = cfg?.cacheBytes ?? 0
    setBusy(true)
    try { await api.clearCache(); await refreshConfig(); toast.success('Preview cache cleared', was ? `${fmtBytes(was)} freed. Photos take a moment longer to open the first time.` : undefined) } catch (e) { toast.error('Couldn’t clear the cache', (e as Error).message) }
    setBusy(false)
  }
  const open = (path: string) => void api.revealPath(path).catch((e) => toast.error('Couldn’t open the folder', (e as Error).message))
  const dir = cfg?.dataDir ?? ''
  const where = (name: string, path: string, note: string) => <div className="where"><div><b>{name}</b><span title={path}>{path}</span><p>{note}</p></div><Button size="sm" onClick={() => open(path)}>Open folder</Button></div>
  return <Dialog title="Settings" onClose={close} width={560} footer={<Button onClick={close}>Close</Button>}>
    <div className="set">
      <section><h3>Editing</h3>
        <Toggle label="Move to the next photo after flagging, rating or labeling" checked={!!settings.autoAdvance} onChange={(v) => void saveSettings({ autoAdvance: v })} />
        <TextField label="Copyright added to imported photos" placeholder="© 2026 Your name" value={copy} onChange={setCopy} onCommit={saveCopy} /></section>
      {cfg && <section><h3>Storage</h3>
        {where('Library', dir, 'Your edits, ratings and collections. Back this folder up. Daily backups of the catalog are in it too.')}
        {where('Dropped photos', joinPath(dir, 'Uploads'), 'Photos you drag onto the window are copied here.')}
        <div className="where"><div><b>Preview cache</b><span className="num">{fmtBytes(cfg.cacheBytes)}{cfg.cacheLimitBytes ? ` of ${fmtBytes(cfg.cacheLimitBytes)}` : ''}</span><p>Decoded photos, kept so they open instantly. Safe to clear.</p></div><Button size="sm" disabled={busy || !cfg.cacheBytes} onClick={() => void clear()}>{busy ? 'Clearing' : 'Clear cache'}</Button></div></section>}
      <Addons />
      {cfg && <section><h3>About</h3><p className="para">Ephoto {cfg.version}. Everything runs on this computer; nothing is uploaded.</p>
        <p className="hint0">Subject masks {cfg.ai.subject ? 'available' : 'not installed'}. Face detection {cfg.ai.face ? 'available' : 'not installed'}. Large-area fill {cfg.ai.inpaint ? 'available' : 'uses the built-in method'}.</p></section>}
    </div>
  </Dialog>
}
