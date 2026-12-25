import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { useLibrary } from '../state/library'
import { uid } from '../types/edits'
import type { ExportSettings, FsListing } from '../types/models'
import { Button, Dialog, IconButton, Segmented, TextField } from '../ui/kit'
import { baseName } from '../library/format'
import { nPhotos } from '../batch/run'
import { ExportForm } from './ExportForm'
import { BUILTIN_EXPORTS, outputSize, previewName, runExport } from './exportRun'
import { FolderBrowser } from './FolderBrowser'
import { saveSettings, useSession } from './session'

const same = (a: ExportSettings, b: ExportSettings) => JSON.stringify({ ...a, dest: '' }) === JSON.stringify({ ...b, dest: '' })

export function ExportDialog({ ids, onClose }: { ids: string[]; onClose(): void }) {
  const settings = useSession((s) => s.settings), saved = settings.exportPresets ?? [], photos = useLibrary((s) => s.photos)
  const [s, setS] = useState<ExportSettings>(() => structuredClone(settings.lastExport ?? BUILTIN_EXPORTS[0].settings))
  const [choosing, setChoosing] = useState(false), [listing, setListing] = useState<FsListing | null>(null), [naming, setNaming] = useState<string | null>(null)
  const first = photos.get(ids[0])!, gone = ids.filter((id) => photos.get(id)?.missing).length
  const [w, h] = outputSize(first, s.resize), many = ids.length > 1
  const set = (p: Partial<ExportSettings>) => setS((o) => ({ ...o, ...p }))
  const use = (x: ExportSettings) => setS((o) => ({ ...structuredClone(x), dest: x.dest || o.dest }))
  const go = () => { void saveSettings({ lastExport: s }); onClose(); void runExport(ids, s) }
  const save = () => { const name = naming?.trim(); if (name) void saveSettings({ exportPresets: [...saved.filter((x) => x.name !== name), { id: uid(), name, settings: s }] }); setNaming(null) }
  if (choosing) return <Dialog title="Export to" onClose={() => setChoosing(false)} width={680} footer={<><Button variant="ghost" onClick={() => setChoosing(false)}>Back</Button><Button variant="primary" disabled={!listing} onClick={() => { set({ dest: listing!.path }); setChoosing(false) }}>{listing ? `Export to ${baseName(listing.path)}` : 'Choose'}</Button></>}>
    <FolderBrowser compact initial={s.dest || first.folder} onListing={setListing} /></Dialog>
  const item = (name: string, note: string, x: ExportSettings, del?: () => void) => <li key={name}><button type="button" className={same(x, s) ? 'on' : ''} aria-pressed={same(x, s)} onClick={() => use(x)}><b>{name}</b><span>{note}</span></button>{del && <IconButton label={`Delete ${name}`} onClick={del}><Trash2 size={13} /></IconButton>}</li>
  return <Dialog title={many ? `Export ${nPhotos(ids.length)}` : `Export ${first.fileName}`} onClose={onClose} width={860} footer={<>
    {gone > 0 && <span className="foot-note bad">{gone === ids.length ? 'The original files can’t be found, so there is nothing to export.' : `${nPhotos(gone)} will fail: the original file can’t be found.`}</span>}
    <Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={gone === ids.length || (s.resize.mode !== 'none' && !s.resize.value)} onClick={go}>{`Export ${nPhotos(ids.length)}`}</Button></>}>
    <div className="exp">
      <div className="exp-p"><ul>{BUILTIN_EXPORTS.map((x) => item(x.name, x.note, x.settings))}{saved.map((x) => item(x.name, x.settings.dest ? `To ${baseName(x.settings.dest)}` : x.settings.format.toUpperCase() + (x.settings.resize.mode === 'none' ? '' : `, ${x.settings.resize.value}${x.settings.resize.value2 ? ` × ${x.settings.resize.value2}` : ''}`), x.settings, () => void saveSettings({ exportPresets: saved.filter((y) => y.id !== x.id) })))}</ul>
        {naming === null ? <Button size="sm" variant="ghost" onClick={() => setNaming('')}>Save these settings…</Button>
          : <form className="save-as" onSubmit={(e) => { e.preventDefault(); save() }} onKeyDownCapture={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); save() } }}><TextField label="Preset name" hideLabel autoFocus placeholder="Preset name" value={naming} onChange={setNaming} /><Button size="sm" type="submit" disabled={!naming.trim()}>Save</Button></form>}</div>
      <div className="exp-f">
        <div className="ef"><span>Save to</span><div className="grow"><Segmented label="Save to" value={s.dest ? 'folder' : 'beside'} onChange={(v) => (v === 'beside' ? set({ dest: '' }) : setChoosing(true))} options={[{ value: 'beside', label: 'Exports folder beside the original' }, { value: 'folder', label: 'One folder' }]} />
          {s.dest && <div className="dest"><span title={s.dest}>{s.dest}</span><Button size="sm" onClick={() => setChoosing(true)}>Change</Button></div>}</div></div>
        <ExportForm s={s} set={set} sizeNote={`${w} × ${h} px${many ? ' for the first photo' : ''}`} nameNote={many ? `${previewName(first, s)}, ${previewName(photos.get(ids[1])!, s, 2)}${ids.length > 2 ? '…' : ''}` : previewName(first, s)} />
      </div>
    </div>
  </Dialog>
}
