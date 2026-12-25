import type { EditParams } from '../../types/edits'
import { dev, ui } from '../actions'
let raf = 0, t: ReturnType<typeof setTimeout> | undefined
/** Show an edit on the main canvas while the pointer rests on an item. */
export function hoverPreview(make: ((e: EditParams) => EditParams) | null) {
  cancelAnimationFrame(raf); clearTimeout(t)
  if (make) t = setTimeout(() => { raf = requestAnimationFrame(() => ui().set({ preview: make(dev().edit) })) }, ui().preview ? 0 : 90)
  else if (ui().preview) t = setTimeout(() => ui().set({ preview: null }), 40)
}
