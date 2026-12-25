import { useEffect, useState } from 'react'
import { ImageDown } from 'lucide-react'
import { isFileDrag } from '../library/dnd'
import { toast } from '../ui/toast'
import { filesFromDrop, uploadFiles } from './importRun'

/** Drop photos or folders from the desktop anywhere on the window. */
export function DropToImport() {
  const [over, setOver] = useState(false)
  useEffect(() => {
    let depth = 0
    const enter = (e: DragEvent) => { if (isFileDrag(e)) { depth++; setOver(true) } }
    const leave = (e: DragEvent) => { if (isFileDrag(e) && --depth <= 0) { depth = 0; setOver(false) } }
    const move = (e: DragEvent) => { if (isFileDrag(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = 'copy' } }
    const drop = async (e: DragEvent) => {
      if (!isFileDrag(e)) return
      e.preventDefault(); depth = 0; setOver(false)
      const files = await filesFromDrop(e.dataTransfer!)
      if (files.length) await uploadFiles(files); else toast.show('No photos in what you dropped')
    }
    addEventListener('dragenter', enter); addEventListener('dragleave', leave); addEventListener('dragover', move); addEventListener('drop', drop)
    return () => { removeEventListener('dragenter', enter); removeEventListener('dragleave', leave); removeEventListener('dragover', move); removeEventListener('drop', drop) }
  }, [])
  return over ? <div className="dropzone"><div><ImageDown size={34} strokeWidth={1.4} /><b>Drop to add these photos</b><p>They are copied into Ephoto’s Uploads folder. Use Import to edit photos where they already are.</p></div></div> : null
}
