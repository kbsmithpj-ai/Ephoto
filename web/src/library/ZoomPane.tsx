import { useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { api } from '../api/client'
import type { Photo } from '../types/models'
import { cx as classes, drag, MAC } from '../ui/kit'
import { usePixelRatio } from '../ui/pixels'
import { preload } from './Thumb'

/** a box and the size it has on screen */
export function useSize() {
  const box = useRef<HTMLDivElement>(null), [dim, setDim] = useState({ w: 0, h: 0 })
  useEffect(() => { const ro = new ResizeObserver(([e]) => setDim({ w: e.contentRect.width, h: e.contentRect.height })); ro.observe(box.current!); return () => ro.disconnect() }, [])
  return { box, dim }
}
/** view of one photo: `zoom` false = fit; true = pixel size of the 1600 preview. cx, cy = image point held at the centre (0..1) */
export interface View { zoom: boolean; cx: number; cy: number }
export const FIT: View = { zoom: false, cx: 0.5, cy: 0.5 }

/** shared by loupe and survey, so that several panes move together and Space / Z works in both */
export const useZoom = create<View>(() => FIT)
export const toggleZoom = () => useZoom.setState((v) => (v.zoom ? FIT : { zoom: true }))

/** Fit / zoomed preview with drag to pan */
export function ZoomPane({ photo, onContextMenu }: { photo: Photo; onContextMenu?(e: React.MouseEvent): void }) {
  const view = useZoom(), onView = useZoom.setState
  const { box, dim } = useSize(), dpr = usePixelRatio()
  const [ready, setReady] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const big = api.thumbUrl(photo, 1600), small = api.thumbUrl(photo, 512)
  useEffect(() => {
    setFailed(false)
    return preload(big, () => setReady(big), () => setFailed(true))
  }, [big])
  const a = photo.aspect || 1.5
  const fitW = Math.min(dim.w, dim.h * a)
  const zoomW = Math.max((a >= 1 ? 1600 : 1600 * a) / dpr, fitW * 1.6)
  const w = view.zoom ? zoomW : fitW, h = w / a
  const clampC = (c: number, size: number, avail: number) => (size <= avail ? 0.5 : Math.min(1 - avail / size / 2, Math.max(avail / size / 2, c)))
  const cx = clampC(view.cx, w, dim.w), cy = clampC(view.cy, h, dim.h)
  const left = dim.w / 2 - cx * w, top = dim.h / 2 - cy * h

  const down = (e: React.PointerEvent) => {
    if (e.button !== 0 || (MAC && e.ctrlKey)) return // Ctrl+click on a Mac opens the menu
    const el = box.current!, r = el.getBoundingClientRect(), sx = e.clientX, sy = e.clientY
    el.setPointerCapture(e.pointerId)
    let moved = false
    drag(el, (ev) => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return
      moved = true
      if (view.zoom) onView({ zoom: true, cx: clampC(cx - (ev.clientX - sx) / w, w, dim.w), cy: clampC(cy - (ev.clientY - sy) / h, h, dim.h) })
    }, () => {
      if (moved) return
      if (view.zoom) return onView(FIT)
      // zoom into the clicked spot, keeping it under the pointer
      const px = (sx - r.left - left) / w, py = (sy - r.top - top) / h
      onView({ zoom: true, cx: px - (sx - r.left - dim.w / 2) / zoomW, cy: py - ((sy - r.top - dim.h / 2) * a) / zoomW })
    })
  }
  return <div ref={box} className={classes('zp', view.zoom && 'zoomed')} onPointerDown={down} onContextMenu={onContextMenu}>
    {dim.w > 0 && (failed ? <p className="zp-bad">No preview for this photo. {photo.missing ? 'The original file can’t be found.' : ''}</p> : <img src={ready === big ? big : small} alt={photo.title || photo.fileName} draggable={false} style={{ left, top, width: w, height: h }} />)}
  </div>
}
