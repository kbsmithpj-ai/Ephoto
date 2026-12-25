import { useEffect, useState } from 'react'
import { Camera, FolderOpen, Images } from 'lucide-react'
import { api } from '../api/client'
import { Button, Progress } from '../ui/kit'
import { toast } from '../ui/toast'
import { openImport } from './dialogs'
import { sortPlaces, type Place } from './FolderBrowser'
import { startImport } from './importRun'
import { defaultDest } from './ImportDialog'
import { useSession } from './session'

interface Found { place: Place; count: number; dest: string }
/** Nothing in the library yet: find the camera card or the Pictures folder and offer it as one click. */
export function FirstRun() {
  const [found, setFound] = useState<Found[] | null>(null), [busy, setBusy] = useState(false)
  const job = useSession((s) => s.jobs.find((j) => j.kind === 'import' && j.state === 'running')), copyright = useSession((s) => s.settings.defaultCopyright)
  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const home = await api.fs(''), out: Found[] = []
        for (const place of sortPlaces(home.places).filter((p) => p.kind === 'camera' || p.kind === 'pictures').slice(0, 3)) {
          try { const l = await api.fs(place.path); const count = l.photoCount + l.entries.reduce((s, e) => s + (e.isDir ? e.photoCount : 0), 0); if (count) out.push({ place, count, dest: defaultDest(l) }) } catch { /* not readable: skip it */ }
        }
        if (live) setFound(out)
      } catch { if (live) setFound([]) }
    })()
    return () => { live = false }
  }, [])
  const go = async (f: Found) => {
    setBusy(true)
    const card = f.place.kind === 'camera'
    try { await startImport({ paths: [f.place.path], recursive: true, mode: card ? 'copy' : 'add', dest: card ? f.dest : undefined, copyright }) } catch (e) { toast.error('The import didn’t start', (e as Error).message) }
    setBusy(false)
  }
  const f = found?.[0], rest = found?.slice(1) ?? []
  return <div className="first">
    <h1>Bring in your first photos</h1>
    {job ? <div className="first-job"><Progress value={job.total ? job.done / job.total : null} label={job.title} /><p>{job.message || 'Looking for photos'}</p></div> : <>
      <p>Ephoto never changes your original files. Edits are kept separately, on this computer.</p>
      <div className="first-go">
        {f && <Button variant="primary" disabled={busy} icon={f.place.kind === 'camera' ? <Camera size={16} /> : <Images size={16} />} onClick={() => void go(f)}>{f.place.kind === 'camera' ? `Copy ${f.count.toLocaleString()} photos from ${f.place.name}` : `Add ${f.count.toLocaleString()} photos from ${f.place.name}`}</Button>}
        {rest.map((r) => <Button key={r.place.path} disabled={busy} onClick={() => void go(r)}>{`Add ${r.count.toLocaleString()} from ${r.place.name}`}</Button>)}
        <Button variant={found && !f ? 'primary' : 'default'} icon={<FolderOpen size={16} />} onClick={openImport}>Choose a folder</Button>
      </div>
      <p className="fine">{f?.place.kind === 'camera' ? `The copies go to ${f.dest}, sorted by day.` : f ? 'The files stay where they are.' : 'Put your camera’s SD card in, or pick any folder.'} You can also drop photos onto this window.</p>
    </>}
  </div>
}
