import { useState } from 'react'
import { useStyles } from '../batch/run'
import type { FsListing } from '../types/models'
import { Button, Checkbox, Dialog, Segmented, TextField } from '../ui/kit'
import { toast } from '../ui/toast'
import { FolderBrowser, joinPath } from './FolderBrowser'
import { startImport } from './importRun'
import { saveSettings, useSession } from './session'
import { baseName } from '../library/format'

export function StylePicker({ value, onChange, label }: { value: string; onChange(v: string): void; label: string }) {
  const { recipes, presets } = useStyles()
  const groups = [...new Set(presets.map((p) => p.group))]
  return <label className="tf"><span>{label}</span><select className="sel" value={value} onChange={(e) => onChange(e.target.value)}>
    <option value="">Nothing</option>
    {recipes.length > 0 && <optgroup label="Recipes">{recipes.map((r) => <option key={r.id} value={`recipe:${r.id}`}>{r.name}</option>)}</optgroup>}
    {groups.map((g) => <optgroup key={g} label={`${g} presets`}>{presets.filter((p) => p.group === g).map((p) => <option key={p.id} value={`preset:${p.id}`}>{p.name}</option>)}</optgroup>)}
  </select></label>
}

export const defaultDest = (l: FsListing | null) => { const p = l?.places.find((x) => x.kind === 'pictures') ?? l?.places.find((x) => x.kind === 'home'); return p ? joinPath(p.path, 'Ephoto') : '' }
const onCard = (l: FsListing) => l.places.some((p) => p.kind === 'camera' && l.path.startsWith(p.path))

export function ImportDialog({ onClose }: { onClose(): void }) {
  const settings = useSession((s) => s.settings)
  const [l, setL] = useState<FsListing | null>(null), [picked, setPicked] = useState<Set<string>>(new Set())
  const [mode, setMode] = useState<'add' | 'copy' | null>(null), [dest, setDest] = useState(settings.importDest ?? ''), [choosing, setChoosing] = useState(false), [destL, setDestL] = useState<FsListing | null>(null)
  const [recursive, setRecursive] = useState(true), [keywords, setKeywords] = useState(''), [copyright, setCopyright] = useState(settings.defaultCopyright ?? ''), [then, setThen] = useState(''), [busy, setBusy] = useState(false)
  const m = mode ?? (l && onCard(l) ? 'copy' : 'add'), to = dest || defaultDest(l)
  const sub = l?.entries.reduce((s, e) => s + (e.isDir ? e.photoCount : 0), 0) ?? 0
  const n = picked.size || (l ? l.photoCount + (recursive ? sub : 0) : 0)
  const go = async () => {
    if (!l) return
    setBusy(true)
    try {
      await startImport({ paths: picked.size ? [...picked] : [l.path], recursive, mode: m, dest: m === 'copy' ? to : undefined, keywords: keywords.split(',').map((k) => k.trim()).filter(Boolean), copyright: copyright.trim() || undefined, then })
      if (m === 'copy' && dest && dest !== settings.importDest) void saveSettings({ importDest: dest })
      onClose()
    } catch (e) { toast.error('The import didn’t start', (e as Error).message); setBusy(false) }
  }
  if (choosing) return <Dialog title="Copy photos to" onClose={() => setChoosing(false)} width={680} footer={<><Button variant="ghost" onClick={() => setChoosing(false)}>Back</Button><Button variant="primary" disabled={!destL} onClick={() => { setDest(destL!.path); setChoosing(false) }}>{destL ? `Copy to ${baseName(destL.path)}` : 'Choose'}</Button></>}>
    <FolderBrowser key="dest" compact initial={dest || l?.places.find((p) => p.kind === 'pictures')?.path} onListing={setDestL} /></Dialog>
  return <Dialog title="Import photos" onClose={onClose} width={940} footer={<>
    <span className="foot-note num">{!l ? '' : picked.size ? `${picked.size} ticked` : n ? (recursive && sub ? `Everything in ${baseName(l.path)} and the folders inside it` : `Everything in ${baseName(l.path)}`) : 'No photos here'}</span>
    <Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!n || busy || (m === 'copy' && !to)} onClick={() => void go()}>{busy ? 'Starting' : n ? `Import ${n.toLocaleString()} ${n === 1 ? 'photo' : 'photos'}` : 'Import'}</Button></>}>
    <div className="imp">
      <FolderBrowser initial={l?.path} onListing={setL} picked={picked} onPicked={setPicked} />
      <div className="imp-opt">
        <Segmented label="What to do with the files" value={m} onChange={(v) => setMode(v as 'add' | 'copy')} options={[{ value: 'add', label: 'Add in place' }, { value: 'copy', label: 'Copy' }]} />
        {m === 'add' ? <p className="hint0">The files stay where they are. Best for photos already on this computer.</p>
          : <><p className="hint0">Copies are checked against the originals and sorted into a folder for each day.</p><div className="dest"><span title={to}><bdi>{to || 'No folder chosen'}</bdi></span><Button size="sm" onClick={() => setChoosing(true)}>Change</Button></div></>}
        <Checkbox label="Include folders inside" checked={recursive} onChange={setRecursive} disabled={picked.size > 0} />
        <TextField label="Add keywords" placeholder="Separate with commas" value={keywords} onChange={setKeywords} />
        <TextField label="Copyright" value={copyright} onChange={setCopyright} />
        <StylePicker label="Then apply" value={then} onChange={setThen} />
      </div>
    </div>
  </Dialog>
}
