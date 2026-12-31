import { useState } from 'react'
import { PresetOptions } from '../batch/PresetOptions'
import { nPhotos, useStyles } from '../batch/run'
import type { FsListing } from '../types/models'
import { Button, Checkbox, Dialog, FolderRow, Segmented, TextField } from '../ui/kit'
import { toast } from '../ui/toast'
import { DropZone } from './DropZone'
import { ChooseFolder, FolderBrowser, joinPath, photosInside } from './FolderBrowser'
import { startImport } from './importRun'
import { saveSettings, useSession } from './session'
import { baseName, words } from '../library/format'
import { isInside } from '../state/library'

export const defaultDest = (l: FsListing | null) => { const p = l?.places.find((x) => x.kind === 'pictures') ?? l?.places.find((x) => x.kind === 'home'); return p ? joinPath(p.path, 'Ephoto') : '' }
const onCard = (l: FsListing) => l.places.some((p) => p.kind === 'camera' && isInside(l.path, p.path))

export function ImportDialog({ onClose }: { onClose(): void }) {
  const settings = useSession((s) => s.settings), { recipes, presets } = useStyles()
  const [l, setL] = useState<FsListing | null>(null), [picked, setPicked] = useState<Set<string>>(new Set())
  const [mode, setMode] = useState<'add' | 'copy' | null>(null), [dest, setDest] = useState(settings.importDest ?? ''), [folder, setFolder] = useState(''), [choosing, setChoosing] = useState(false)
  const [recursive, setRecursive] = useState(true), [keywords, setKeywords] = useState(''), [copyright, setCopyright] = useState(settings.defaultCopyright ?? ''), [then, setThen] = useState(''), [busy, setBusy] = useState(false)
  const m = mode ?? (l && onCard(l) ? 'copy' : 'add'), to = dest || defaultDest(l)
  const sub = l ? photosInside(l) : 0
  const n = picked.size || (l ? l.photoCount + (recursive ? sub : 0) : 0)
  const go = async () => {
    if (!l) return
    setBusy(true)
    try {
      await startImport({ paths: picked.size ? [...picked] : [l.path], recursive, mode: m, dest: m === 'copy' ? to : undefined, folder: m === 'copy' ? folder.trim() : undefined, keywords: words(keywords), copyright: copyright.trim() || undefined, then })
      if (m === 'copy' && dest && dest !== settings.importDest) void saveSettings({ importDest: dest })
      onClose()
    } catch (e) { toast.error('The import didn’t start', e); setBusy(false) }
  }
  if (choosing) return <ChooseFolder title="Copy photos to" verb="Copy to" initial={dest || l?.places.find((p) => p.kind === 'pictures')?.path} onPick={setDest} onClose={() => setChoosing(false)} />
  return <Dialog title="Import photos" onClose={onClose} width={940}
    note={<span className="foot-note num">{!l ? '' : picked.size ? `${picked.size} ticked` : n ? `Everything in ${baseName(l.path)}${recursive && sub ? ' and the folders inside it' : ''}` : 'No photos here'}</span>}
    action={<Button variant="primary" disabled={!n || busy || (m === 'copy' && !to)} onClick={() => void go()}>{busy ? 'Starting' : n ? `Import ${nPhotos(n)}` : 'Import'}</Button>}>
    <DropZone />
    <p className="imp-or">Or browse the folders and cards on this computer</p>
    <div className="imp">
      <FolderBrowser initial={l?.path} onListing={setL} picked={picked} onPicked={setPicked} />
      <div className="imp-opt">
        <Segmented label="What to do with the files" value={m} onChange={(v) => setMode(v)} options={{ add: 'Add in place', copy: 'Copy' }} />
        {m === 'add' ? <p className="hint0">The files stay where they are. Best for photos already on this computer. To put them in a new folder, choose Copy.</p>
          : <><p className="hint0">Copies are checked against the originals.</p><FolderRow path={to} onChange={() => setChoosing(true)}><bdi>{to || 'No folder chosen'}</bdi></FolderRow>
            <TextField label="New folder in there" placeholder="For example: Summer in Italy" value={folder} onChange={setFolder} />
            <p className="hint0">{folder.trim() ? 'All the copies go into this folder. It is created if it isn’t there yet.' : 'Without a name, the copies are sorted into a folder for each day.'}</p></>}
        <Checkbox label="Include folders inside" checked={recursive} onChange={setRecursive} disabled={picked.size > 0} />
        <TextField label="Add keywords" placeholder="Separate with commas" value={keywords} onChange={setKeywords} />
        <TextField label="Copyright" value={copyright} onChange={setCopyright} />
        <label className="tf"><span>Then apply</span><select className="sel" value={then} onChange={(e) => setThen(e.target.value)}>
          <option value="">Nothing</option>
          {recipes.length > 0 && <optgroup label="Recipes">{recipes.map((r) => <option key={r.id} value={`recipe:${r.id}`}>{r.name}</option>)}</optgroup>}
          <PresetOptions presets={presets} prefix="preset:" suffix=" presets" />
        </select></label>
      </div>
    </div>
  </Dialog>
}
