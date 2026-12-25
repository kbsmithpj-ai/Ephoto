import { useEffect, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import { api } from '../../api/client'
import { useDevelop } from '../../state/develop'
import type { Snapshot } from '../../types/models'
import { normalizeEdit } from '../../types/edits'
import { Button, IconButton, TextField, useMenu } from '../../ui/kit'
import { toast } from '../../ui/toast'
import { dev, ui } from '../actions'

const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

export function HistoryPanel() {
  const history = useDevelop((s) => s.history), index = useDevelop((s) => s.index)
  if (!history.length) return <p className="dv-empty">Every change you make to a photo is listed here. Click one to go back to it.</p>
  return (
    <div className="dv-scroll dv-list" onPointerLeave={() => ui().set({ preview: null })}>
      {[...history.keys()].reverse().map((i) => (
        <button type="button" key={i} className={i === index ? 'on' : i > index ? 'later' : ''} aria-current={i === index}
          onPointerEnter={() => ui().set({ preview: i === dev().index ? null : history[i].edit })} onClick={() => { ui().set({ preview: null }); dev().goto(i) }}>
          <span>{history[i].label}</span><time className="num">{time(history[i].at)}</time></button>
      ))}
    </div>
  )
}

export function SnapshotsPanel() {
  const id = useDevelop((s) => s.photoId)
  const [list, setList] = useState<Snapshot[] | null>(null), [name, setName] = useState(''), [error, setError] = useState<string | null>(null)
  const menu = useMenu()
  useEffect(() => {
    if (!id) return
    let live = true
    setList(null); setError(null)
    api.snapshots(id).then((l) => live && setList(l), (e) => live && setError(e.message))
    return () => { live = false }
  }, [id])
  const add = async () => {
    if (!id) return
    const n = name.trim() || `Snapshot ${(list?.length ?? 0) + 1}`
    try { const s = await api.addSnapshot(id, n, dev().edit); if (dev().photoId === id) setList((l) => [s, ...(l ?? [])]); setName('') } catch (e) { toast.error('Snapshot not saved', (e as Error).message) }
  }
  const apply = (s: Snapshot) => { ui().set({ preview: null }); const e = normalizeEdit(s.edit); dev().update((d) => { Object.assign(d, structuredClone(e)) }, `Snapshot: ${s.name}`) }
  const remove = async (s: Snapshot) => { try { await api.deleteSnapshot(s.photoId, s.id); setList((l) => l?.filter((x) => x.id !== s.id) ?? null) } catch (e) { toast.error('Snapshot not deleted', (e as Error).message) } }
  return <>
    <form className="dv-row dv-pad" onSubmit={(e) => { e.preventDefault(); void add() }}>
      <div className="dv-grow"><TextField label="Snapshot name" hideLabel value={name} onChange={setName} placeholder="Name this version" /></div>
      <Button type="submit" size="sm" disabled={!id}>Save snapshot</Button>
    </form>
    {error ? <p className="dv-empty">{error}</p> : list?.length === 0 ? <p className="dv-empty">Save a version of this photo to compare ideas or come back later.</p> :
      <div className="dv-scroll dv-list" onPointerLeave={() => ui().set({ preview: null })}>
        {list?.map((s) => <div key={s.id} className="dv-snap" onPointerEnter={() => ui().set({ preview: normalizeEdit(s.edit) })}>
          <button type="button" onClick={() => apply(s)}><span>{s.name}</span><time>{new Date(s.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}</time></button>
          <IconButton label={`Options for ${s.name}`} onClick={(e) => menu.open(e, [{ label: 'Apply', onSelect: () => apply(s) }, 'sep', { label: 'Delete snapshot', danger: true, onSelect: () => void remove(s) }])}><MoreHorizontal size={14} /></IconButton>
        </div>)}
      </div>}
    {menu.node}
  </>
}
