import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FolderSearch, ImageOff, RefreshCw } from 'lucide-react'
import { api } from '../api/client'
import { useDevelop, useDevOf } from '../state/develop'
import { useLibrary } from '../state/library'
import { same } from '../types/edits'
import type { Photo } from '../types/models'
import { Button, cx, drag, listen } from '../ui/kit'
import { pixelRatio } from '../ui/pixels'
import { dev, reopen, setFull, ui } from './actions'
import { LocateDialog } from './LocateDialog'
import { clamp, localPt } from './geometry'
import { attach, clearReadout, fitOf, panBy, readAt, session, useSession, zoomBy } from './view'
import { CropOverlay, useCropCanvasStyle } from './tools/CropTool'
import { HealOverlay } from './tools/HealOverlay'
import { MaskOverlay } from './tools/MaskOverlay'
import { SplitOverlay, TargetedOverlay, WbOverlay } from './tools/SmallOverlays'
import { useUi } from './ui'

/** wheel resizes the brush while one is in hand */
const wheelIsSize = () => dev().tool === 'heal' || (dev().tool === 'mask' && ui().drawing?.kind === 'brush')
export function resizeBrush(f: number) {
  const k = dev().tool === 'mask' ? 'brush' : 'heal'
  ui().patch(k, { size: clamp(ui()[k].size * f, 0.0008, 0.3) })
}

export function Stage() {
  const wrap = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null)
  const { photoId, tool, loading, error } = useDevOf('photoId', 'tool', 'loading', 'error'), photo = useLibrary((s) => (photoId ? s.photos.get(photoId) : undefined))
  const ses = useSession()
  const space = useUi((s) => s.spaceHeld), free = useUi((s) => s.view.mode !== 'fit'), targeted = useUi((s) => !!s.targeted), cropping = useUi((s) => !!s.crop), full = useUi((s) => !!s.full)
  const split = useDevelop((s) => s.compareSplit !== null)
  const cropStyle = useCropCanvasStyle()
  // exactly as big as the pixels drawn into it (currentView), so none are stretched when the stage isn't a whole number of them
  const { w, h, dpr } = useUi((s) => s.stage), drawn = { width: Math.round(w * dpr) / dpr, height: Math.round(h * dpr) / dpr }

  useLayoutEffect(() => {
    const el = wrap.current!
    const measure = () => { const r = el.getBoundingClientRect(), stage = { w: r.width, h: r.height, dpr: pixelRatio() }; if (stage.w && !same(stage, ui().stage)) ui().set({ stage }) }
    measure()
    const ro = new ResizeObserver(measure); ro.observe(el)
    const stop = listen(window, { resize: measure })
    const detach = attach(canvas.current!)
    return () => { ro.disconnect(); stop(); detach() }
  }, [])

  const local = (e: { clientX: number; clientY: number }) => localPt(wrap.current!, e)
  // native listener: React's wheel handler is passive and can't stop page zoom
  useEffect(() => {
    const el = wrap.current!
    const wheel = (e: WheelEvent) => {
      if ((e.target as Element).closest('.dv-pill, dialog')) return
      e.preventDefault()
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
      if (ui().crop) return
      if (!e.ctrlKey && !e.metaKey && wheelIsSize()) return resizeBrush(Math.exp(-d * 0.0015))
      // pinch arrives as ctrl+wheel with small deltas
      zoomBy(Math.exp(-d * (e.ctrlKey && Math.abs(d) < 40 ? 0.012 : 0.0018)), local(e))
    }
    return listen(el, { wheel }, { passive: false })
  }, [])

  const down = (e: React.PointerEvent) => {
    if (cropping || !free || e.button > 1) return
    const el = wrap.current!
    let x = e.clientX, y = e.clientY
    e.preventDefault(); el.classList.add('grabbing')
    drag(window, (ev) => { panBy(ev.clientX - x, ev.clientY - y); x = ev.clientX; y = ev.clientY }, () => el.classList.remove('grabbing'))
  }

  const missing = !!photo?.missing || (loading === 'error' && /missing|not found|no longer|moved/i.test(error ?? ''))
  const failed = !missing && (loading === 'error' ? error : ses.photoId === photoId && ses.level === null ? ses.error : null)
  const ready = ses.level !== null && ses.photoId === photoId
  return (
    <div ref={wrap} className={cx('dv-stage', free && 'free', full && 'full')} role="application" aria-label={photo ? `Photo ${photo.fileName}` : 'Photo'} tabIndex={-1}
      onPointerDown={down} onDoubleClick={(e) => { if (photo && tool === 'none' && !targeted && !(e.target as Element).closest('.dv-state, .dv-split, dialog')) setFull(!full) }}
      onPointerMove={(e) => readAt(local(e))} onPointerLeave={clearReadout}>
      {photo && !ready && !missing && <Placeholder photo={photo} />}
      <canvas ref={canvas} className={cropping ? 'crop' : ''} style={{ ...(cropping ? cropStyle : drawn), visibility: ready && !missing ? 'visible' : 'hidden' }} />
      {ready && !missing && <>
        {tool === 'heal' && !space && <HealOverlay />}
        {tool === 'mask' && !space && <MaskOverlay />}
        {tool === 'wbPicker' && !space && <WbOverlay />}
        {targeted && !space && <TargetedOverlay />}
        {tool === 'none' && split && !space && <SplitOverlay />}
        {cropping && <CropOverlay />}
      </>}
      {photo && missing && <Missing photo={photo} />}
      {failed && <div className="dv-state"><ImageOff size={28} /><h3>This photo didn’t open</h3><p>{failed}</p><Button icon={<RefreshCw size={14} />} onClick={() => (loading === 'error' && photoId ? reopen(photoId) : session?.retry())}>Try again</Button></div>}
      {ses.unsupported && <div className="dv-state"><ImageOff size={28} /><h3>Ephoto needs WebGL 2 to draw photos</h3><p>Turn on hardware acceleration in your browser settings, then reload. ({ses.unsupported})</p></div>}
      {!photo && !photoId && <div className="dv-state"><h3>No photo open</h3><p>Pick a photo in the filmstrip, or go back to the library with G.</p></div>}
      <Status />
      {full && <WayBack />}
    </div>
  )
}

function Placeholder({ photo }: { photo: Photo }) {
  const stage = useUi((s) => s.stage); useUi((s) => s.full)
  const a = photo.aspect || photo.width / photo.height || 1.5, w = a * fitOf({ w: a, h: 1 }) / stage.dpr
  return <img key={photo.id} className="dv-ph" alt="" draggable={false} src={api.thumbUrl(photo, 1600)} style={{ width: w, height: w / a }} />
}

/** Says for a moment how to leave the full view. */
function WayBack() {
  const [show, setShow] = useState(true)
  useEffect(() => { const t = setTimeout(() => setShow(false), 2500); return () => clearTimeout(t) }, [])
  return show ? <div className="dv-pill top" role="status">Double-click or press Esc to go back</div> : null
}

/** One quiet line at the bottom of the canvas. Appears only when something takes longer than a moment. */
function Status() {
  const { busy, level, error, photoId } = useSession(), { photoId: cur, loading, before } = useDevOf('photoId', 'loading', 'before')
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
      <Button onClick={() => { useLibrary.getState().upsert([{ ...photo, missing: false }]); reopen(photo.id) }}>Try again</Button></div>
    {open && <LocateDialog photo={photo} onClose={() => setOpen(false)} />}</div>
}
