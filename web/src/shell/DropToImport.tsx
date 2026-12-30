import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ImageDown } from 'lucide-react'
import { isFileDrag } from '../library/dnd'
import { listen } from '../ui/kit'
import { toast } from '../ui/toast'
import { openDrop, useDialogs } from './dialogs'
import { filesFromDrop, uploadFiles } from './importRun'

/** Drop photos or folders from the desktop anywhere on the window. */
export function DropToImport() {
  const [over, setOver] = useState(false), zone = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (over) zone.current?.showPopover?.() }, [over]) // above an open dialog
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
        if (!files.length) return void toast.show('No photos in what you dropped')
        const open = useDialogs.getState().open?.kind
        if (!open || open === 'import' || open === 'drop') openDrop(files); else await uploadFiles(files) // another dialog may hold unsaved work
      },
    })
  }, [])
  return over ? <div ref={zone} popover="manual" className="dropzone"><div><ImageDown size={34} strokeWidth={1.4} /><b>Drop to add these photos</b><p>They are copied into Ephoto’s Uploads folder. Use Import to edit photos where they already are.</p></div></div> : null
}
