import { useEffect, useState } from 'react'
import { CornerLeftUp, File, Folder } from 'lucide-react'
import { api } from '../api/client'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import type { FsListing, Photo } from '../types/models'
import { Button, Dialog, IconButton, TextField } from '../ui/kit'
import { toast } from '../ui/toast'
import { dev } from './actions'
import './develop.css'

/** Point a moved photo at its new place. Browses folders on this computer. */
export function LocateDialog({ photo, onClose }: { photo: Photo; onClose(): void }) {
  const sep = photo.path.includes('\\') ? '\\' : '/'
  const [at, setAt] = useState(photo.folder), [list, setList] = useState<FsListing | null>(null), [path, setPath] = useState(''), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false)
  useEffect(() => {
    let on = true
    setError(null)
    api.fs(at).then((l) => on && setList(l), (e) => { if (!on) return; if (at && !list) setAt(''); else setError(e.message) })
    return () => { on = false }
  }, [at])
  useEffect(() => { const hit = list?.entries.find((e) => !e.isDir && e.name === photo.fileName); if (hit) setPath(hit.path) }, [list])
  const save = async () => {
    setBusy(true); setError(null)
    try {
      const p = await api.locate(photo.id, path.trim())
      useLibrary.getState().upsert([p])
      if (dev().photoId === p.id) { useDevelop.setState({ photoId: null }); void dev().open(p.id) }
      toast.success(`Found ${p.fileName}`); onClose()
    } catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return (
    <Dialog title={`Find ${photo.fileName}`} width={560} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!path.trim() || busy} onClick={() => void save()}>Use this file</Button></>}>
      <div className="dv-form">
        <div className="dv-row"><IconButton label="Up one folder" disabled={!list?.parent} onClick={() => setAt(list!.parent!)}><CornerLeftUp size={15} /></IconButton><span className="dv-path" title={list?.path}>{list?.path ?? '…'}</span></div>
        <div className="dv-files">
          {!at && list?.places.map((p) => <button type="button" key={'p' + p.path} onClick={() => setAt(p.path)}><Folder size={14} />{p.name}</button>)}
          {list?.entries.map((e) => <button type="button" key={e.path} className={e.path === path ? 'on' : ''} onClick={() => (e.isDir ? setAt(e.path) : setPath(e.path))}>{e.isDir ? <Folder size={14} /> : <File size={14} />}{e.name}</button>)}
          {list && !list.entries.length && <p className="dv-empty">Nothing here that Ephoto can open.</p>}
        </div>
        <TextField label="Or paste the full path" value={path} onChange={setPath} placeholder={`${photo.folder}${sep}${photo.fileName}`} />
        {error && <p className="dv-error">{error}</p>}
      </div>
    </Dialog>
  )
}
