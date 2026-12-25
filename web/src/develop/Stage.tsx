import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FolderSearch, ImageOff, RefreshCw } from 'lucide-react'
import { api } from '../api/client'
import { useDevelop } from '../state/develop'
import { useLibrary } from '../state/library'
import type { Photo } from '../types/models'
import { Button } from '../ui/kit'
import { dev, ui } from './actions'
import { LocateDialog } from './LocateDialog'
import { attach, clearReadout, currentView, outSize, panBy, readAt, requestRender, session, toggleZoom, useSession, zoomBy, zoomTo } from './view'
import { CropOverlay, useCropCanvasStyle } from './tools/CropTool'
import { HealOverlay } from './tools/HealOverlay'
import { MaskOverlay } from './tools/MaskOverlay'
import { SplitOverlay, TargetedOverlay, WbOverlay } from './tools/SmallOverlays'
import { useUi } from './ui'

/** wheel resizes the brush while one is in hand */
const wheelIsSize = () => dev().tool === 'heal' || (dev().tool === 'mask' && ui().drawing?.kind === 'brush')
export function resizeBrush(f: number) {
  const k = dev().tool === 'mask' ? 'brush' : 'heal'
  ui().patch(k, { size: Math.min(0.3, Math.max(0.0008, ui()[k].size * f)) })
}

export function Stage() {
  const wrap = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null)
  const photoId = useDevelop((s) => s.photoId), photo = useLibrary((s) => (photoId ? s.photos.get(photoId) : undefined))
  const tool = useDevelop((s) => s.tool), loading = useDevelop((s) => s.loading), error = useDevelop((s) => s.error)
  const ses = useSession()
  const space = useUi((s) => s.spaceHeld), free = useUi((s) => s.view.mode !== 'fit'), targeted = useUi((s) => !!s.targeted), cropping = useUi((s) => !!s.crop)
  const split = useDevelop((s) => s.compareSplit !== null)
  const cropStyle = useCropCanvasStyle()

  useLayoutEffect(() => {
    const el = wrap.current!
    const measure = () => { const r = el.getBoundingClientRect(); const n = { w: Math.round(r.width), h: Math.round(r.height), dpr: devicePixelRatio }, s = ui().stage; if (n.w && (n.w !== s.w || n.h !== s.h || n.dpr !== s.dpr)) ui().set({ stage: n }) }
    measure()
    const ro = new ResizeObserver(measure); ro.observe(el); addEventListener('resize', measure)
    const detach = attach(canvas.current!)
    return () => { ro.disconnect(); removeEventListener('resize', measure); detach() }
  }, [])

  // native listener: React's wheel handler is passive and can't stop page zoom
  useEffect(() => {
    const el = wrap.current!
    const wheel = (e: WheelEvent) => {
      if ((e.target as Element).closest('.dv-pill, dialog')) return
      e.preventDefault()
      const r = el.getBoundingClientRect(), at = { x: e.clientX - r.left, y: e.clientY - r.top }
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
      if (ui().crop) return
      if (!e.ctrlKey && !e.metaKey && wheelIsSize()) return resizeBrush(Math.exp(-d * 0.0015))
      // pinch arrives as ctrl+wheel with small deltas
      zoomBy(Math.exp(-d * (e.ctrlKey && Math.abs(d) < 40 ? 0.012 : 0.0018)), at)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  const local = (e: { clientX: number; clientY: number }) => { const r = wrap.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top } }
  const down = (e: React.PointerEvent) => {
    if (cropping || !(e.button === 1 || e.button === 0)) return
    const el = wrap.current!
    let x = e.clientX, y = e.clientY
    if (!free) return
    e.preventDefault(); el.classList.add('grabbing')
    const move = (ev: PointerEvent) => { panBy(ev.clientX - x, ev.clientY - y); x = ev.clientX; y = ev.clientY }
    const up = () => { el.classList.remove('grabbing'); removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up) }
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up)
  }

  const missing = !!photo?.missing || (loading === 'error' && /missing|not found|no longer|moved/i.test(error ?? ''))
  const failed = !missing && (loading === 'error' ? error : ses.photoId === photoId && ses.level === null ? ses.error : null)
  const ready = ses.level !== null && ses.photoId === photoId
  return (
    <div ref={wrap} className={`dv-stage t-${tool}${free ? ' free' : ''}${space ? ' space' : ''}`} role="application" aria-label={photo ? `Photo ${photo.fileName}` : 'Photo'} tabIndex={-1}
      onPointerDown={down} onDoubleClick={(e) => { if (tool === 'none' && !targeted) toggleZoom(local(e)) }}
      onPointerMove={(e) => { const p = local(e); readAt(p.x, p.y) }} onPointerLeave={clearReadout}>
      {photo && !ready && !missing && <Placeholder photo={photo} />}
      <canvas ref={canvas} className={cropping ? 'crop' : ''} style={{ ...(cropping ? cropStyle : undefined), visibility: ready && !missing ? 'visible' : 'hidden' }} />
      {ready && !missing && <>
        {tool === 'heal' && !space && <HealOverlay />}
        {tool === 'mask' && !space && <MaskOverlay />}
        {tool === 'wbPicker' && !space && <WbOverlay />}
        {targeted && !space && <TargetedOverlay />}
        {tool === 'none' && split && !space && <SplitOverlay />}
        {cropping && <CropOverlay />}
      </>}
      {photo && missing && <Missing photo={photo} />}
      {failed && <div className="dv-state"><ImageOff size={28} /><h3>This photo didn’t open</h3><p>{failed}</p><Button icon={<RefreshCw size={14} />} onClick={() => { if (loading === 'error' && photoId) { useDevelop.setState({ photoId: null }); void dev().open(photoId) } else session?.retry() }}>Try again</Button></div>}
      {ses.unsupported && <div className="dv-state"><ImageOff size={28} /><h3>Ephoto needs WebGL 2 to draw photos</h3><p>Turn on hardware acceleration in your browser settings, then reload. ({ses.unsupported})</p></div>}
      {!photo && !photoId && <div className="dv-state"><h3>No photo open</h3><p>Pick a photo in the filmstrip, or go back to the library with G.</p></div>}
      <Status />
    </div>
  )
}

function Placeholder({ photo }: { photo: Photo }) {
  const stage = useUi((s) => s.stage)
  const a = photo.aspect || photo.width / photo.height || 1.5, w = Math.min(stage.w - 48, (stage.h - 48) * a)
  return <img key={photo.id} className="dv-ph" alt="" draggable={false} src={api.thumbUrl(photo, 1600)} style={{ width: w, height: w / a }} />
}

/** One quiet line at the bottom of the canvas. Appears only when something takes longer than a moment. */
function Status() {
  const { busy, level, error, photoId } = useSession(), loading = useDevelop((s) => s.loading), cur = useDevelop((s) => s.photoId), before = useDevelop((s) => s.before)
  const text = error && level ? error : busy.heal ? 'Healing…' : busy.mask ? 'Finding the selection…' : loading === 'info' || (busy.pixels && photoId === cur) ? 'Opening…' : busy.full ? 'Loading full detail…' : null
  const [show, setShow] = useState<string | null>(null)
  useEffect(() => { if (!text) return setShow(null); const t = setTimeout(() => setShow(text), show ? 0 : 250); return () => clearTimeout(t) }, [text])
  if (before) return <div className="dv-pill">Before</div>
  if (!show) return null
  return <div className="dv-pill" role="status">{error && level ? <>{show} <button type="button" onClick={() => session?.retry()}>Try again</button></> : show}</div>
}

function Missing({ photo }: { photo: Photo }) {
  const [open, setOpen] = useState(false)
  return <div className="dv-state"><ImageOff size={28} /><h3>{photo.fileName} has moved</h3>
    <p>It was last at <b>{photo.path}</b>. Your edits are safe. If the drive is unplugged, connect it and try again; if the file moved, show Ephoto where it is now.</p>
    <div className="dv-row"><Button variant="primary" icon={<FolderSearch size={14} />} onClick={() => setOpen(true)}>Find the file</Button>
      <Button onClick={() => { useDevelop.setState({ photoId: null }); useLibrary.getState().upsert([{ ...photo, missing: false }]); void dev().open(photo.id) }}>Try again</Button></div>
    {open && <LocateDialog photo={photo} onClose={() => setOpen(false)} />}</div>
}
export { currentView, outSize, requestRender, zoomTo }
