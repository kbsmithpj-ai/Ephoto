import { useEffect, useRef, useState } from 'react'
import { useDevelop } from '../../state/develop'
import { useLibrary } from '../../state/library'
import { dev, patch } from '../actions'
import { clamp } from '../geometry'
import { signed, useDrag } from '../params'
import { onHistogram, onReadout } from '../view'

const ZONES = [['basic.blacks', 'Blacks', 0.1], ['basic.shadows', 'Shadows', 0.32], ['basic.exposure', 'Exposure', 0.68], ['basic.highlights', 'Highlights', 0.9], ['basic.whites', 'Whites', 1]] as const

export function Histogram() {
  const cv = useRef<HTMLCanvasElement>(null), read = useRef<HTMLSpanElement>(null), box = useRef<HTMLDivElement>(null)
  const clipping = useDevelop((s) => s.clipping), photo = useLibrary((s) => s.photos.get(s.activeId ?? '')), before = useDevelop((s) => s.before)
  const [clip, setClip] = useState({ low: false, high: false }), [zone, setZone] = useState<number | null>(null), [pointer, setPointer] = useState(false)
  useEffect(() => onHistogram((h) => {
    const c = cv.current; if (!c) return
    const k = devicePixelRatio, w = Math.round(c.clientWidth * k), H = Math.round(c.clientHeight * k)
    if (c.width !== w || c.height !== H) { c.width = w; c.height = H }
    const g = c.getContext('2d')!; g.clearRect(0, 0, w, H)
    // scale to the bulk of the picture, not to a single clipped or black spike
    const all: number[] = []
    for (const a of [h.r, h.g, h.b]) for (let i = 2; i < 254; i++) all.push(a[i])
    all.sort((a, b) => a - b)
    const top = Math.max(1, all[Math.floor(all.length * 0.985)] * 1.25)
    const draw = (a: Uint32Array, color: string) => {
      g.beginPath(); g.moveTo(0, H)
      for (let i = 0; i < 256; i++) { const v = i > 0 && i < 255 ? (a[i - 1] + 2 * a[i] + a[i + 1]) / 4 : a[i]; g.lineTo((i / 255) * w, H - Math.min(1, v / top) * (H - 2 * k)) }
      g.lineTo(w, H); g.closePath(); g.fillStyle = color; g.fill()
    }
    g.globalCompositeOperation = 'lighter'
    draw(h.r, 'rgb(150 40 36)'); draw(h.g, 'rgb(38 118 44)'); draw(h.b, 'rgb(40 66 160)')
    g.globalCompositeOperation = 'source-over'
    setClip((o) => (o.low === h.clipLow && o.high === h.clipHigh ? o : { low: h.clipLow, high: h.clipHigh }))
  }), [])
  useEffect(() => onReadout((r) => { setPointer(!!r); if (r && read.current) { const p = r.rgb.map((v) => ((v / 255) * 100).toFixed(0).padStart(3)); read.current.textContent = `R ${p[0]}   G ${p[1]}   B ${p[2]} %` } }), [])
  const at = (e: { clientX: number }) => { const r = box.current!.getBoundingClientRect(), x = (e.clientX - r.left) / r.width; return Math.max(0, ZONES.findIndex((z) => x <= z[2])) }
  const down = useDrag((e) => {
    const [p, name] = ZONES[at(e)], ev = p.endsWith('exposure'), k = p.split('.')[1] as 'exposure', v0 = dev().edit.basic[k]
    let v = v0
    return { move: (m, dx) => { const q = m.shiftKey ? 0.25 : 1; v = ev ? clamp(Math.round((v0 + (dx / 90) * q) * 100) / 100, -5, 5) : clamp(Math.round(v0 + dx * 0.7 * q), -100, 100); patch(p, v, name, false) }, up: () => dev().commit(`${name} ${signed(v, ev ? 2 : 0)}`) }
  })
  const toggle = (k: 'shadows' | 'highlights') => dev().set({ clipping: { ...clipping, [k]: !clipping[k] } })
  const exif = photo ? [photo.iso && `ISO ${photo.iso}`, photo.focal && `${Math.round(photo.focal)} mm`, photo.aperture && `ƒ/${photo.aperture}`, photo.shutter && `${photo.shutter} s`].filter(Boolean) as string[] : []
  return (
    <div className="dv-hist">
      <div ref={box} className="dv-histbox" onPointerDown={down} onPointerMove={(e) => !e.buttons && setZone(at(e))} onPointerLeave={() => setZone(null)}>
        <canvas ref={cv} aria-label="Histogram" role="img" />
        {zone !== null && <i className="z" style={{ left: `${(zone ? ZONES[zone - 1][2] : 0) * 100}%`, right: `${(1 - ZONES[zone][2]) * 100}%` }}><b>{ZONES[zone][1]}</b></i>}
        <button type="button" className={`tri l${clip.low ? ' clip' : ''}${clipping.shadows ? ' on' : ''}`} aria-pressed={clipping.shadows} aria-label="Show clipped shadows" title="Show clipped shadows  (J for both)" onPointerDown={(e) => e.stopPropagation()} onClick={() => toggle('shadows')} />
        <button type="button" className={`tri r${clip.high ? ' clip' : ''}${clipping.highlights ? ' on' : ''}`} aria-pressed={clipping.highlights} aria-label="Show clipped highlights" title="Show clipped highlights  (J for both)" onPointerDown={(e) => e.stopPropagation()} onClick={() => toggle('highlights')} />
      </div>
      <div className="dv-exif num"><span ref={read} style={{ display: pointer ? '' : 'none', whiteSpace: 'pre' }} />{!pointer && (before ? <span>Original</span> : exif.length ? exif.map((x) => <span key={x}>{x}</span>) : <span>{photo?.camera ?? ''}</span>)}</div>
    </div>
  )
}
