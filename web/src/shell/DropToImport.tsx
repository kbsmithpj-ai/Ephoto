import { useEffect, useState } from 'react'
import { ImageDown } from 'lucide-react'
import { isFileDrag } from '../library/dnd'
import { listen } from '../ui/kit'
import { toast } from '../ui/toast'
import { filesFromDrop, uploadFiles } from './importRun'

/** Drop photos or folders from the desktop anywhere on the window. */
export function DropToImport() {
  const [over, setOver] = useState(false)
  useEffect(() => {
    let depth = 0
    return listen(window, {
      dragenter(e) { if (isFileDrag(e)) { depth++; setOver(true) } },
      dragleave(e) { if (isFileDrag(e) && --depth <= 0) { depth = 0; setOver(false) } },
      dragover(e) { if (isFileDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } },
      async drop(e) {
        if (!isFileDrag(e)) return
        e.preventDefault(); depth = 0; setOver(false)
        const files = await filesFromDrop(e.dataTransfer)
        if (files.length) await uploadFiles(files); else toast.show('No photos in what you dropped')
      },
    })
  }, [])
  return over ? <div className="dropzone"><div><ImageDown size={34} strokeWidth={1.4} /><b>Drop to add these photos</b><p>They are copied into Ephoto’s Uploads folder. Use Import to edit photos where they already are.</p></div></div> : null
}
