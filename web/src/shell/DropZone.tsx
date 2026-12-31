import { useRef } from 'react'
import { ImageDown } from 'lucide-react'
import { cx } from '../ui/kit'
import { openDrop } from './dialogs'

const TYPES = 'image/*,.raf,.dng,.nef,.cr2,.cr3,.arw,.orf,.rw2,.pef,.srw,.heic,.heif,.hif'
/** Shows that photos can be dropped, and opens the computer's own file window when it is clicked. DropToImport takes the drop, here as anywhere else. */
export function DropZone({ small }: { small?: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  return <>
    <button type="button" className={cx('drop-here', small && 'small')} onClick={() => input.current?.click()}>
      <ImageDown size={small ? 18 : 26} strokeWidth={1.5} /><span><b>{small ? 'Drop photos here' : 'Drop photos or folders here'}</b><em>{small ? 'or click to choose' : 'or click to choose photos'}</em></span></button>
    <input ref={input} type="file" multiple hidden accept={TYPES} aria-label="Choose photos" onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) openDrop(f) }} />
  </>
}
