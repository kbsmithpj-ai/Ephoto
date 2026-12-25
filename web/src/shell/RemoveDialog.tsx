import { useState } from 'react'
import { nameOf, nPhotos } from '../batch/run'
import { removePhotos } from '../library/actions'
import { useLibrary } from '../state/library'
import { Button, Checkbox, Dialog } from '../ui/kit'

export function RemoveDialog({ ids, onClose }: { ids: string[]; onClose(): void }) {
  const [files, setFiles] = useState(false)
  const photos = useLibrary((s) => s.photos), copies = ids.every((id) => photos.get(id)?.masterId), what = ids.length === 1 ? nameOf(ids[0]) : nPhotos(ids.length)
  const go = () => { onClose(); void removePhotos(ids, files) }
  return <Dialog title={`Remove ${what}?`} onClose={onClose} width={440} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant={files ? 'danger' : 'primary'} autoFocus onClick={go}>{files ? `Move ${ids.length === 1 ? 'file' : `${ids.length.toLocaleString()} files`} to trash` : `Remove ${ids.length === 1 ? 'photo' : nPhotos(ids.length)}`}</Button></>}>
    <p className="para">{copies ? 'Only the virtual copies go. The photos they were made from stay.' : files ? 'The original files go to your computer’s trash, along with their edits in Ephoto.' : 'This takes them out of Ephoto along with their edits. The original files stay where they are.'}</p>
    {!copies && <Checkbox label="Also move the original files to the trash" checked={files} onChange={setFiles} />}
  </Dialog>
}
