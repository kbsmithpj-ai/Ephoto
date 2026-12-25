import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { useLibrary } from '../state/library'
import { uid } from '../types/edits'
import type { ExportSettings } from '../types/models'
import { Button, Dialog, Field, FolderRow, IconButton, NameForm, Segmented } from '../ui/kit'
import { baseName } from '../library/format'
import { nPhotos } from '../batch/run'
import { ExportForm } from './ExportForm'
import { BUILTIN_EXPORTS, outputSize, previewName, runExport } from './exportRun'
import { ChooseFolder } from './FolderBrowser'
import { saveSettings, useSession } from './session'

const same = (a: ExportSettings, b: ExportSettings) => JSON.stringify({ ...a, dest: '' }) === JSON.stringify({ ...b, dest: '' })

export function ExportDialog({ ids, onClose }: { ids: string[]; onClose(): void }) {
  const settings = useSession((s) => s.settings), saved = settings.exportPresets ?? [], photos = useLibrary((s) => s.photos)
  const [s, setS] = useState<ExportSettings>(() => structuredClone(settings.lastExport ?? BUILTIN_EXPORTS[0].settings))
  const [choosing, setChoosing] = useState(false), [naming, setNaming] = useState<string | null>(null)
  const first = photos.get(ids[0])!, gone = ids.filter((id) => photos.get(id)?.missing).length
  const [w, h] = outputSize(first, s.resize), many = ids.length > 1
  const set = (p: Partial<ExportSettings>) => setS((o) => ({ ...o, ...p }))
  const use = (x: ExportSettings) => setS((o) => ({ ...structuredClone(x), dest: x.dest || o.dest }))
  const go = () => { void saveSettings({ lastExport: s }); onClose(); void runExport(ids, s) }
  const save = () => { const name = naming?.trim(); if (name) void saveSettings({ exportPresets: [...saved.filter((x) => x.name !== name), { id: uid(), name, settings: s }] }); setNaming(null) }
  if (choosing) return <ChooseFolder title="Export to" verb="Export to" initial={s.dest || first.folder} onPick={(dest) => set({ dest })} onClose={() => setChoosing(false)} />
  const item = (name: string, note: string, x: ExportSettings, del?: () => void, on = same(x, s)) => <li key={name}><button type="button" className={on ? 'on' : ''} aria-pressed={on} onClick={() => use(x)}><b>{name}</b><span>{note}</span></button>{del && <IconButton label={`Delete ${name}`} onClick={del}><Trash2 size={13} /></IconButton>}</li>
  return <Dialog title={`Export ${many ? nPhotos(ids.length) : first.fileName}`} onClose={onClose} width={860}
    note={gone > 0 && <span className="foot-note bad">{gone === ids.length ? 'The original files can’t be found, so there is nothing to export.' : `${nPhotos(gone)} will fail: the original file can’t be found.`}</span>}
    action={<Button variant="primary" disabled={gone === ids.length || !w || !h} onClick={go}>{`Export ${nPhotos(ids.length)}`}</Button>}>
    <div className="exp">
      <div className="exp-p"><ul>{BUILTIN_EXPORTS.map((x) => item(x.name, x.note, x.settings))}{saved.map((x) => item(x.name, x.settings.dest ? `To ${baseName(x.settings.dest)}` : x.settings.format.toUpperCase() + (x.settings.resize.mode === 'none' ? '' : `, ${x.settings.resize.value}${x.settings.resize.value2 ? ` × ${x.settings.resize.value2}` : ''}`), x.settings, () => void saveSettings({ exportPresets: saved.filter((y) => y.id !== x.id) })))}</ul>
        {naming === null ? <Button size="sm" variant="ghost" onClick={() => setNaming('')}>Save these settings…</Button>
          : <NameForm label="Preset name" action="Save" value={naming} onChange={setNaming} onSave={save} />}</div>
      <div className="exp-f">
        <Field label="Save to" grow><Segmented label="Save to" value={s.dest ? 'folder' : 'beside'} onChange={(v) => (v === 'beside' ? set({ dest: '' }) : setChoosing(true))} options={{ beside: 'Exports folder beside the original', folder: 'One folder' }} />
          {s.dest && <FolderRow path={s.dest} onChange={() => setChoosing(true)} />}</Field>
        <ExportForm s={s} set={set} sizeNote={`${w} × ${h} px${many ? ' for the first photo' : ''}`} nameNote={many ? `${previewName(first, s)}, ${previewName(photos.get(ids[1])!, s, 2)}${ids.length > 2 ? '…' : ''}` : previewName(first, s)} />
      </div>
    </div>
  </Dialog>
}
