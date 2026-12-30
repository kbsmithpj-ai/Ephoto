import { useEffect, useState } from 'react'
import { useLibrary } from '../state/library'
import type { EditParams, SectionKey } from '../types/edits'
import { Button, Dialog } from '../ui/kit'
import { store, stored } from '../ui/stored'
import { Thumb } from '../library/Thumb'
import { copySettings, currentEdit, nameOf, USUAL } from './run'
import { changedSections } from './RecipeEditor'
import { SectionPicker } from './SectionPicker'
import './batch.css'

const KEY = 'ephoto.sync'
/** Choose which settings of one photo go to the clipboard. */
export function CopyDialog({ id, onClose }: { id: string; onClose(): void }) {
  const p = useLibrary((s) => s.photos.get(id))
  const [edit, setEdit] = useState<EditParams | null>(null), [err, setErr] = useState<string | null>(null)
  const [keys, setKeys] = useState<SectionKey[]>(() => { const v = stored(KEY, USUAL); return Array.isArray(v) && v.length ? v : USUAL })
  useEffect(() => { currentEdit(id).then(setEdit, (e) => setErr((e as Error).message)) }, [id])
  const go = () => { store(KEY, keys); onClose(); void copySettings(id, keys) }
  return <Dialog title="Copy settings" onClose={onClose} width={560} action={<Button variant="primary" autoFocus disabled={!edit || !keys.length} onClick={go}>{`Copy ${keys.length} ${keys.length === 1 ? 'setting' : 'settings'}`}</Button>}>
    <div className="sync-h">{p && <Thumb photo={p} long={120} />}<div><b>{`From ${nameOf(id)}`}</b><p>Paste them onto any photos you select next.</p></div></div>
    {err && <p className="hint0 bad" role="alert">{err}</p>}
    <SectionPicker value={keys} changed={edit ? changedSections(edit) : []} onChange={setKeys} />
  </Dialog>
}
