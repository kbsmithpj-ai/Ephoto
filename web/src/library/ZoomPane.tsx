import { useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { Photo } from '../types/models'

/** view of one photo: `zoom` false = fit; true = pixel size of the 1600 preview. cx, cy = image point held at the centre (0..1) */
export interface View { zoom: boolean; cx: number; cy: number }
export const FIT: View = { zoom: false, cx: 0.5, cy: 0.5 }

/** Fit / zoomed preview with drag to pan. The view is controlled so several panes can move together. */
export function ZoomPane({ photo, view, onView, onContextMenu }: { photo: Photo; view: View; onView(v: View): void; onContextMenu?(e: React.MouseEvent): void }) {
  const box = useRef<HTMLDivElement>(null)
  const [dim, setDim] = useState({ w: 0, h: 0 })
  const [ready, setReady] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => { const ro = new ResizeObserver(([e]) => setDim({ w: e.contentRect.width, h: e.contentRect.height })); ro.observe(box.current!); return () => ro.disconnect() }, [])
  const big = api.thumbUrl(photo, 1600), small = api.thumbUrl(photo, 512)
  useEffect(() => {
    setFailed(false)
    const im = new Image(); im.src = big
    let live = true
    im.decode().then(() => live && setReady(big), () => live && setFailed(true))
    return () => { live = false; if (!im.complete) im.src = '' }
  }, [big])
  const a = photo.aspect || 1.5
  const fitW = Math.min(dim.w, dim.h * a), dpr = devicePixelRatio || 1
  const native = (a >= 1 ? 1600 : 1600 * a) / dpr
  const zoomW = Math.max(native, fitW * 1.6)
  const w = view.zoom ? zoomW : fitW, h = w / a
  const clampC = (c: number, size: number, avail: number) => (size <= avail ? 0.5 : Math.min(1 - avail / size / 2, Math.max(avail / size / 2, c)))
  const cx = clampC(view.cx, w, dim.w), cy = clampC(view.cy, h, dim.h)
  const left = dim.w / 2 - cx * w, top = dim.h / 2 - cy * h

  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const el = box.current!, r = el.getBoundingClientRect(), sx = e.clientX, sy = e.clientY
    el.setPointerCapture(e.pointerId)
    let moved = false
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return
      moved = true
      if (view.zoom) onView({ zoom: true, cx: clampC(cx - (ev.clientX - sx) / w, w, dim.w), cy: clampC(cy - (ev.clientY - sy) / h, h, dim.h) })
    }
    const up = () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up)
      if (moved) return
      if (view.zoom) return onView(FIT)
      // zoom into the clicked spot, keeping it under the pointer
      const px = (sx - r.left - left) / w, py = (sy - r.top - top) / h, zw = zoomW, zh = zw / a
      onView({ zoom: true, cx: px - (sx - r.left - dim.w / 2) / zw, cy: py - (sy - r.top - dim.h / 2) / zh })
    }
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up)
  }
  const url = ready === big ? big : small
  return <div ref={box} className={`zp${view.zoom ? ' zoomed' : ''}`} onPointerDown={down} onContextMenu={onContextMenu}>
    {dim.w > 0 && (failed ? <p className="zp-bad">No preview for this photo. {photo.missing ? 'The original file can’t be found.' : ''}</p> : <img src={url} alt={photo.title || photo.fileName} draggable={false} style={{ left, top, width: w, height: h }} />)}
  </div>
}
