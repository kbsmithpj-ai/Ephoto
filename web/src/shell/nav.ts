import { useLibrary } from '../state/library'
import { toast } from '../ui/toast'

const lib = () => useLibrary.getState()
export const goGrid = () => lib().setView('grid')
export function goDevelop() {
  const s = lib()
  if (!s.activeId || !s.photos.has(s.activeId)) {
    const id = s.targets()[0] ?? s.visible[0]
    if (!id) return void toast.show('Add a photo first', 'Import photos, then press D to develop one.')
    s.setSelection([id], id)
  }
  lib().setView('develop')
}
export function goLoupe() {
  const { activeId, visible, select } = lib()
  if (!activeId) { if (!visible.length) return; select(visible[0]) }
  lib().setView('loupe')
}
export function goCompare() {
  const s = lib()
  if (s.selection.size < 2) {
    // one photo: put it beside its neighbour, which is what comparing a burst needs
    const i = s.activeId ? s.visible.indexOf(s.activeId) : 0, pair = [s.visible[Math.max(0, i)], s.visible[i + 1] ?? s.visible[i - 1]].filter(Boolean)
    if (pair.length < 2) return void toast.show('Select two or more photos to compare')
    s.setSelection(pair, pair[0])
  }
  lib().setView('compare')
}
