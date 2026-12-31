/** The Develop workspace: toolbar, presets and history on the left, canvas, adjustments on the right, filmstrip below. */
import { useEffect } from 'react'
import { Filmstrip } from '../library/Filmstrip'
import { useLibrary } from '../state/library'
import { commitCrop, dev, openPhoto, setFull, ui } from './actions'
import { useDevelop } from '../state/develop'
import { useDevelopKeys } from './keys'
import { LeftPanel } from './panels/LeftPanel'
import { RightPanel } from './panels/RightPanel'
import { Stage } from './Stage'
import { Toolbar } from './Toolbar'
import { panels, useUi } from './ui'
import './develop.css'

/** The open photo follows the library's active photo. */
function useActivePhoto() {
  useEffect(() => {
    const s = useLibrary.getState(), first = s.activeId ?? s.visible[0]
    if (first) { if (!s.activeId) s.setSelection([first], first); openPhoto(first) }
    const off = useLibrary.subscribe((a, b) => {
      if (a.activeId === b.activeId || !a.activeId) return
      const cur = dev().photoId
      // Cmd/Ctrl-clicking more photos builds a group around the one being edited, so that its edit can go to all of them
      if (cur && a.selection !== b.selection && a.selection.size > b.selection.size && a.selection.has(cur) && b.selection.has(cur)) return useLibrary.setState({ activeId: cur })
      if (a.activeId !== cur) openPhoto(a.activeId)
    })
    return () => { off(); if (ui().crop) commitCrop(); setFull(false); ui().set({ preview: null, drawing: null, targeted: null }); dev().close() }
  }, [])
}

export default function DevelopView() {
  useActivePhoto()
  useDevelopKeys()
  const film = useUi((s) => s.film), { left, right } = panels.use(), ready = useDevelop((s) => !!s.info), failed = useDevelop((s) => s.loading === 'error')
  return (
    <div className="dv" data-failed={failed || undefined} onContextMenu={(e) => { if ((e.target as Element).closest('.dv-stage')) e.preventDefault() }}>
      <Toolbar />
      <div className="dv-main">
        {left && <div className="dv-guard" inert={!ready}><LeftPanel /></div>}
        <div className="dv-centre"><Stage />{film && <div className="dv-film"><Filmstrip height={84} /></div>}</div>
        {right && <div className="dv-guard" inert={!ready}><RightPanel /></div>}
      </div>
    </div>
  )
}
