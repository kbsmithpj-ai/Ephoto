import { useMemo } from 'react'
import { X } from 'lucide-react'
import { useLib, useLibrary } from '../state/library'
import { IconButton, useMenu } from '../ui/kit'
import { exposure, stem } from './format'
import { survey } from './layout'
import { FlagButtons, LabelDots, Stars } from './marks'
import { photoMenu } from './photoMenu'
import { useZoom } from './Loupe'
import { useSize, ZoomPane } from './ZoomPane'
import * as act from './actions'

const MAX = 12
/** Compare the selected photos side by side. Panes zoom and pan together. */
export function Survey() {
  const { visible, selection, activeId, photos } = useLib('visible', 'selection', 'activeId', 'photos')
  const { view } = useZoom(), menu = useMenu(), { box, dim } = useSize()
  const all = useMemo(() => visible.filter((id) => selection.has(id)), [visible, selection])
  const ps = all.slice(0, MAX).map((id) => photos.get(id)!)
  const { cols, rows } = survey(ps.map((p) => p.aspect || 1.5), dim.w, dim.h, 10, 34)
  return <div className="survey">
    <div ref={box} className="survey-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows || 1}, minmax(0, 1fr))` }}>
      {ps.map((p) => <figure key={p.id} className={p.id === activeId ? 'act' : ''} onPointerDownCapture={() => useLibrary.setState({ activeId: p.id })} onContextMenu={(e) => menu.open(e, photoMenu(p.id))}>
        <ZoomPane photo={p} view={view} onView={(v) => useZoom.setState({ view: v })} />
        <figcaption><span className="nm" title={exposure(p)}>{stem(p.fileName)}</span><FlagButtons photo={p} tab={0} /><Stars photo={p} always /><LabelDots value={p.label ? [p.label] : []} onPick={(l) => act.label(l, [p.id])} />
          {ps.length > 1 && <IconButton label="Take out of the comparison" onClick={() => useLibrary.getState().select(p.id, 'toggle')}><X size={14} /></IconButton>}</figcaption>
      </figure>)}
    </div>
    {all.length > MAX && <p className="survey-note">Showing the first {MAX} of {all.length} selected photos.</p>}
    {!all.length && <div className="empty"><p>Select two or more photos in the grid, then press C to compare them.</p></div>}
    {menu.node}
  </div>
}
