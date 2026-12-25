import { useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { api } from '../api/client'
import { usePrefs } from '../shell/prefs'
import { useLibrary } from '../state/library'
import { useMenu } from '../ui/kit'
import { Filmstrip } from './Filmstrip'
import { exposure, fmtDate, lookName } from './format'
import { photoMenu } from './photoMenu'
import { FIT, ZoomPane, type View } from './ZoomPane'

/** shared by loupe and survey so Space / Z works in both */
export const useZoom = create<{ view: View }>(() => ({ view: FIT }))
export const toggleZoom = () => useZoom.setState((s) => ({ view: s.view.zoom ? FIT : { ...s.view, zoom: true } }))

export function Loupe() {
  const id = useLibrary((s) => s.activeId), p = useLibrary((s) => (s.activeId ? s.photos.get(s.activeId) : undefined)), visible = useLibrary((s) => s.visible)
  const info = usePrefs((s) => s.loupeInfo), view = useZoom((s) => s.view)
  const menu = useMenu()
  // have the neighbours decoded before the arrow key asks for them
  const keep = useRef<HTMLImageElement[]>([])
  useEffect(() => {
    const i = id ? visible.indexOf(id) : -1
    if (i < 0) return
    const t = setTimeout(() => { keep.current = [i + 1, i - 1, i + 2].map((k) => useLibrary.getState().photos.get(visible[k])).filter((x) => !!x).map((x) => { const im = new Image(); im.src = api.thumbUrl(x!, 1600); return im }) }, 120)
    return () => clearTimeout(t)
  }, [id, visible])
  if (!p) return <div className="empty"><p>Select a photo to view it larger.</p></div>
  return <div className="loupe">
    <div className="loupe-main">
      <ZoomPane photo={p} view={view} onView={(v) => useZoom.setState({ view: v })} onContextMenu={(e) => menu.open(e, photoMenu(p.id))} />
      {info && <div className="loupe-info"><b>{p.title || p.fileName}{p.copyName ? ` · ${p.copyName}` : ''}</b><span>{fmtDate(p.takenAt)}</span><span className="num">{exposure(p)}</span>{p.filmSimulation && <span>{lookName(p.filmSimulation)}</span>}</div>}
    </div>
    <Filmstrip />
    {menu.node}
  </div>
}
