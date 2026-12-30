import { useEffect, useState } from 'react'
import { nPhotos } from '../batch/run'
import { Button, Dialog, TextField } from '../ui/kit'
import { droppedFolder, uploadFiles, withoutPairs } from './importRun'

/** What was dropped is copied into Uploads: ask for the name of a folder there. Enter is enough for those who don't care. */
export function DropDialog({ files, onClose }: { files: File[]; onClose(): void }) {
  const [folder, setFolder] = useState(() => droppedFolder(files)), n = nPhotos(withoutPairs(files).files.length)
  useEffect(() => { const i = document.querySelector<HTMLInputElement>('dialog[open] .drop-form input'); i?.focus(); i?.select() }, [])
  const go = () => { onClose(); void uploadFiles(files, folder.trim()) }
  return <Dialog title={`Add ${n}`} onClose={onClose} width={440} action={<Button variant="primary" onClick={go}>{`Add ${n}`}</Button>}>
    <div className="drop-form" onKeyDownCapture={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); go() } }}>
      <TextField label="Name the folder they go into" placeholder="For example: Summer in Italy" value={folder} onChange={setFolder} />
      <p className="hint0">{folder.trim() ? 'The folder is created inside Ephoto’s Uploads folder, or used if it is already there.' : 'Without a name they go straight into Ephoto’s Uploads folder.'} Your originals stay where they are.</p>
    </div>
  </Dialog>
}
