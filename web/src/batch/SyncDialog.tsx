import { useEffect, useState } from 'react'
import { useLibrary } from '../state/library'
import { SECTIONS, type EditParams, type SectionKey } from '../types/edits'
import { Button, Checkbox, Dialog } from '../ui/kit'
import { Thumb } from '../library/Thumb'
import { copySettings, currentEdit, nameOf, nPhotos, syncJob } from './run'
import { changedSections } from './RecipeEditor'
import './batch.css'

const KEY = 'ephoto.sync'
/** Choose which settings travel from the highlighted photo to the rest of the selection (or to the clipboard). */
export function SyncDialog({ ids, mode, onClose }: { ids: string[]; mode: 'sync' | 'copy'; onClose(): void }) {
  const active = useLibrary((s) => s.activeId), photos = useLibrary((s) => s.photos)
  const [from] = useState(() => (active && ids.includes(active) ? active : ids[0]))
  const to = ids.filter((id) => id !== from)
  const [edit, setEdit] = useState<EditParams | null>(null), [err, setErr] = useState<string | null>(null)
  const [on, setOn] = useState<Set<SectionKey>>(() => { try { const v = JSON.parse(localStorage.getItem(KEY) ?? 'null'); if (Array.isArray(v) && v.length) return new Set(v) } catch { /* use defaults */ } return new Set(SECTIONS.filter((s) => s.on).map((s) => s.key)) })
  useEffect(() => { currentEdit(from).then(setEdit, (e) => setErr((e as Error).message)) }, [from])
  const changed = new Set(edit ? changedSections(edit) : []), keys = SECTIONS.map((s) => s.key).filter((k) => on.has(k)), p = photos.get(from)
  const go = () => { if (!edit) return; localStorage.setItem(KEY, JSON.stringify(keys)); onClose(); if (mode === 'copy') void copySettings(from, keys); else void syncJob(to, structuredClone(edit), keys, 'Settings synced to', p) }
  return <Dialog title={mode === 'copy' ? 'Copy settings' : 'Sync settings'} onClose={onClose} width={560} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" autoFocus disabled={!edit || !keys.length} onClick={go}>{mode === 'copy' ? `Copy ${keys.length} ${keys.length === 1 ? 'setting' : 'settings'}` : `Sync to ${nPhotos(to.length)}`}</Button></>}>
    <div className="sync-h">{p && <Thumb photo={p} size={256} />}<div><b>{mode === 'copy' ? `From ${nameOf(from)}` : `From ${nameOf(from)} to ${nPhotos(to.length)}`}</b><p>{mode === 'copy' ? 'Paste them onto any photos you select next.' : 'The highlighted photo is the source. Click another selected photo in the grid to use that one instead.'}</p></div></div>
    {err && <p className="hint0 bad" role="alert">{err}</p>}
    <div className="sync-q"><Button size="sm" variant="ghost" onClick={() => setOn(new Set(SECTIONS.map((s) => s.key)))}>All</Button><Button size="sm" variant="ghost" onClick={() => setOn(new Set())}>None</Button><Button size="sm" variant="ghost" disabled={!changed.size} onClick={() => setOn(new Set(changed))}>Only what I changed</Button></div>
    <div className="cols">{SECTIONS.map((s) => <Checkbox key={s.key} checked={on.has(s.key)} label={<>{s.label}{changed.has(s.key) && <em className="chg">edited</em>}</>} onChange={(v) => setOn((o) => { const n = new Set(o); v ? n.add(s.key) : n.delete(s.key); return n })} />)}</div>
  </Dialog>
}
