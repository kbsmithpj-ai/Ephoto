import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { create } from 'zustand'
import { FlipHorizontal2, FlipVertical2, Lock, LockOpen, RotateCcwSquare, RotateCwSquare, Ruler } from 'lucide-react'
import { useDevelop } from '../../state/develop'
import { Button, IconButton, Select, Slider } from '../../ui/kit'
import { autoStraighten, cancelCrop, flip, rotate90, setTool, ui } from '../actions'
import { clamp, constrain, cropAspect, dragHandle, fullCrop, moveCrop, rot, withAngle, withAspect, type Crop, type Handle, type Size } from '../geometry'
import { useDrag } from '../params'
import { cropScale, cropValid, cropView, holdRenders, photoSize, requestRender } from '../view'
import { CROP_OVERLAYS, useUi, type CropOverlay as Overlay } from '../ui'

/** Where the photo sits while cropping: photo point (ax, ay) is pinned to the stage centre. */
const useLayout = create<{ ax: number; ay: number; scale: number; moving: boolean }>(() => ({ ax: 0.5, ay: 0.5, scale: 1, moving: true }))
/** the size the user chose, so straightening back and forth never eats the crop */
let wanted: Size = { w: 1, h: 1 }
const remember = (c: Crop) => { const p = photoSize(); wanted = { w: c.w * p.w, h: c.h * p.h } }

let settleT: ReturnType<typeof setTimeout> | undefined
function settle(c: Crop, instant = false) {
  const scale = cropScale(c, photoSize())
  useLayout.setState({ ax: c.cx, ay: c.cy, scale, moving: instant })
  clearTimeout(settleT)
  settleT = setTimeout(() => { cropView.scale = scale; requestRender() }, instant ? 0 : 240)
}
export function setCrop(c: Crop, opts?: { keepWanted?: boolean }) { if (!opts?.keepWanted) remember(c); ui().set({ crop: c }); settle(c) }
export function straightenTo(angle: number) { const c = ui().crop; if (c) setCrop(withAngle(c, clamp(angle, -45, 45), photoSize(), wanted, cropValid()), { keepWanted: true }) }

export function useCropCanvasStyle(): CSSProperties | undefined {
  const crop = useUi((s) => s.crop), stage = useUi((s) => s.stage), l = useLayout()
  useDevelop((s) => s.edit.orient)
  if (!crop) return undefined
  const p = photoSize(), W = p.w * l.scale, H = p.h * l.scale
  return { position: 'absolute', width: W, height: H, left: stage.w / 2 - l.ax * W, top: stage.h / 2 - l.ay * H, transformOrigin: `${l.ax * 100}% ${l.ay * 100}%`, transform: `rotate(${crop.angle}deg)`, transition: l.moving ? 'none' : 'left .22s, top .22s, width .22s, height .22s, transform-origin .22s' }
}

const HANDLES: Handle[] = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se']
export function CropOverlay() {
  const crop = useUi((s) => s.crop)!, stage = useUi((s) => s.stage), overlay = useUi((s) => s.cropOverlay), level = useUi((s) => s.levelTool)
  const orient = useDevelop((s) => s.edit.orient), l = useLayout()
  const [turning, setTurning] = useState(false), [line, setLine] = useState<[number, number, number, number] | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { remember(crop); settle(crop, true) }, [stage, orient])
  const p = photoSize(), s = l.scale
  const [ox, oy] = rot((crop.cx - l.ax) * p.w, (crop.cy - l.ay) * p.h, crop.angle)
  const fw = crop.w * p.w * s, fh = crop.h * p.h * s, fx = stage.w / 2 + ox * s - fw / 2, fy = stage.h / 2 + oy * s - fh / 2
  const end = () => { useLayout.setState({ moving: false }); holdRenders(false); settle(ui().crop!) }

  const handle = (h: Handle) => useDrag((e) => {
    const start = ui().crop!, valid = cropValid()
    useLayout.setState({ moving: true }); holdRenders(true)
    return {
      move: (ev, dx, dy) => ui().set({ crop: { ...dragHandle(ev.shiftKey && !start.aspect ? { ...start, aspect: cropAspect(start, p) } : start, h, dx / s, dy / s, p, ev.altKey, valid), aspect: start.aspect } }),
      up: () => { remember(ui().crop!); end() },
    }
  })
  const drag = HANDLES.map((h) => handle(h))
  const move = useDrag(() => {
    let last = ui().crop!; const start = last, valid = cropValid()
    useLayout.setState({ moving: true }); holdRenders(true)
    // the photo follows the pointer under a still frame
    return { move: (_ev, dx, dy) => { last = moveCrop(start, -dx / s, -dy / s, p, valid); ui().set({ crop: last }); useLayout.setState({ ax: last.cx, ay: last.cy }) }, up: end }
  })
  const outside = useDrag((e) => {
    const r = ref.current!.getBoundingClientRect(), start = ui().crop!, valid = cropValid()
    if (level) {
      const x0 = e.clientX - r.left, y0 = e.clientY - r.top
      return {
        move: (_ev, dx, dy) => setLine([x0, y0, x0 + dx, y0 + dy]),
        up: (ev, moved) => {
          setLine(null)
          const dx = ev.clientX - r.left - x0, dy = ev.clientY - r.top - y0
          if (!moved || Math.hypot(dx, dy) < 12) return
          let a = (Math.atan2(dy, dx) * 180) / Math.PI
          a -= Math.round(a / 90) * 90
          ui().set({ levelTool: false })
          straightenTo(start.angle - a)
        },
      }
    }
    const cx = r.left + stage.w / 2, cy = r.top + stage.h / 2, a0 = Math.atan2(e.clientY - cy, e.clientX - cx)
    let total = 0, prev = a0
    useLayout.setState({ moving: true }); setTurning(true); holdRenders(true)
    return {
      move(ev) {
        const a = Math.atan2(ev.clientY - cy, ev.clientX - cx)
        let d = a - prev; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI
        total += d * (ev.shiftKey ? 0.25 : 1); prev = a
        const c = withAngle(start, clamp(start.angle + (total * 180) / Math.PI, -45, 45), p, wanted, valid)
        ui().set({ crop: c }); useLayout.setState({ ax: c.cx, ay: c.cy })
      },
      up() { setTurning(false); end() },
    }
  })
  const ease = l.moving ? 'none' : 'left .22s, top .22s, width .22s, height .22s'
  const px = { w: Math.round(crop.w * p.w), h: Math.round(crop.h * p.h) }
  return (
    <div ref={ref} className={level ? 'dv-crop level' : 'dv-crop'} onPointerDown={outside}>
      <div className={l.moving ? 'dv-frame live' : 'dv-frame'} style={{ left: fx, top: fy, width: fw, height: fh, transition: ease }} onPointerDown={level ? undefined : move} onDoubleClick={() => setTool('crop')}>
        <Guides kind={turning ? 'grid' : overlay} w={fw} h={fh} fine={turning} />
        {!level && HANDLES.map((h, i) => <b key={h} className={`h-${h}`} onPointerDown={drag[i]} />)}
        <span className="dv-cropsize num">{px.w} × {px.h}{crop.angle ? `  ${crop.angle.toFixed(1)}°` : ''}</span>
      </div>
      {line && <svg className="dv-svg"><line x1={line[0]} y1={line[1]} x2={line[2]} y2={line[3]} stroke="#000" strokeWidth={3} opacity={0.5} /><line x1={line[0]} y1={line[1]} x2={line[2]} y2={line[3]} stroke="var(--accent)" strokeWidth={1.5} /></svg>}
    </div>
  )
}

const G = 0.381966
function Guides({ kind, w, h, fine }: { kind: Overlay; w: number; h: number; fine?: boolean }) {
  if (kind === 'none' || w < 40 || h < 40) return null
  let d = ''
  const v = (t: number) => `M${t * w} 0V${h}`, hz = (t: number) => `M0 ${t * h}H${w}`
  if (kind === 'thirds') d = v(1 / 3) + v(2 / 3) + hz(1 / 3) + hz(2 / 3)
  else if (kind === 'golden') d = v(G) + v(1 - G) + hz(G) + hz(1 - G)
  else if (kind === 'grid') { const n = fine ? 12 : 6; for (let i = 1; i < n; i++) d += v(i / n) + hz(i / n) }
  else if (kind === 'diagonal') { const m = Math.min(w, h); d = `M0 0L${m} ${m}M${w} 0L${w - m} ${m}M0 ${h}L${m} ${h - m}M${w} ${h}L${w - m} ${h - m}` }
  else { // golden spiral, built from quarter ellipses in a shrinking rectangle
    let x = 0, y = 0, cw = w, ch = h
    d = `M0 ${h}`
    for (let i = 0; i < 8; i++) {
      const k = i % 4
      if (k === 0) { const s = cw * (1 - G); d += `A${s} ${ch} 0 0 1 ${x + s} ${y}`; x += s; cw -= s }
      else if (k === 1) { const s = ch * (1 - G); d += `A${cw} ${s} 0 0 1 ${x + cw} ${y + s}`; y += s; ch -= s }
      else if (k === 2) { const s = cw * (1 - G); d += `A${s} ${ch} 0 0 1 ${x + cw - s} ${y + ch}`; cw -= s }
      else { const s = ch * (1 - G); d += `A${cw} ${s} 0 0 1 ${x} ${y + ch - s}`; ch -= s }
    }
  }
  return <svg className="dv-guides" width={w} height={h}><path d={d} fill="none" stroke="#000" strokeWidth={2} opacity={0.25} /><path d={d} fill="none" stroke="#fff" strokeWidth={1} opacity={0.65} /></svg>
}

const RATIOS: [string, string, number][] = [['1:1', '1 : 1  Square', 1], ['5:4', '4 : 5  Portrait feed', 5 / 4], ['4:3', '3 : 4', 4 / 3], ['7:5', '5 : 7  Print', 7 / 5], ['3:2', '2 : 3', 3 / 2], ['16:9', '9 : 16  Wide', 16 / 9]]
const OVERLAY_NAME: Record<Overlay, string> = { thirds: 'Rule of thirds', golden: 'Golden ratio', spiral: 'Golden spiral', diagonal: 'Diagonals', grid: 'Grid', none: 'None' }

export function swapCropAspect() {
  const c = ui().crop; if (!c) return
  const p = photoSize(), a = 1 / (c.aspect ?? cropAspect(c, p))
  setCrop({ ...withAspect({ ...c, w: Math.min(c.w, 0.99) }, a, p, cropValid()), aspect: c.aspect ? a : null })
}
export function nudgeCrop(dx: number, dy: number) { const c = ui().crop; if (c) setCrop(moveCrop(c, dx, dy, photoSize(), cropValid()), { keepWanted: true }) }

export function CropPanel() {
  const crop = useUi((s) => s.crop), overlay = useUi((s) => s.cropOverlay), level = useUi((s) => s.levelTool)
  useDevelop((s) => s.edit.orient)
  const [busy, setBusy] = useState(false), [custom, setCustom] = useState(false), [cw, setCw] = useState('8'), [ch, setCh] = useState('10')
  if (!crop) return null
  const p = photoSize(), orig = p.w / p.h, near = (a: number, b: number) => Math.abs(a / b - 1) < 0.004
  const a = crop.aspect
  const id = custom ? 'custom' : a === null ? 'free' : near(a, orig) ? 'original' : RATIOS.find(([, , r]) => near(a, r) || near(a, 1 / r))?.[0] ?? 'custom'
  const apply = (r: number | null) => setCrop(withAspect(crop, r, p, cropValid()))
  const portrait = cropAspect(crop, p) < 1
  const pick = (v: string) => {
    setCustom(v === 'custom')
    if (v === 'custom') return applyCustom(cw, ch)
    if (v === 'free') return apply(null)
    if (v === 'original') return apply(orig)
    const r = RATIOS.find((x) => x[0] === v)![2]
    apply(portrait ? 1 / r : r)
  }
  const applyCustom = (w: string, h: string) => { const r = parseFloat(w) / parseFloat(h); if (r > 0.05 && r < 20) apply(r) }
  return (
    <div className="dv-tool">
      <p className="dv-hint">Drag the frame to crop, inside it to reposition, outside it to turn.</p>
      <div className="dv-row"><span className="dv-lab">Aspect</span>
        <Select label="Aspect ratio" value={id} onChange={pick} options={[{ value: 'original', label: 'Original' }, { value: 'free', label: 'Free' }, ...RATIOS.map(([v, l]) => ({ value: v, label: l })), { value: 'custom', label: 'Custom…' }]} />
        <IconButton label={a ? 'Unlock the aspect ratio' : 'Lock the aspect ratio'} active={!!a} onClick={() => { setCustom(false); setCrop({ ...crop, aspect: a ? null : cropAspect(crop, p) }) }}>{a ? <Lock size={14} /> : <LockOpen size={14} />}</IconButton>
        <IconButton label="Swap portrait and landscape" keys="X" onClick={swapCropAspect}><SwapIcon /></IconButton>
      </div>
      {id === 'custom' && <div className="dv-row dv-ratio"><input aria-label="Width" value={cw} onChange={(e) => { setCw(e.target.value); applyCustom(e.target.value, ch) }} /><span>:</span><input aria-label="Height" value={ch} onChange={(e) => { setCh(e.target.value); applyCustom(cw, e.target.value) }} /></div>}
      <Slider label="Straighten" value={Number(crop.angle.toFixed(2))} min={-45} max={45} step={0.1} format={(v) => `${v.toFixed(1)}°`}
        onChange={(v) => { useLayout.setState({ moving: true }); const c = withAngle(ui().crop!, v, p, wanted, cropValid()); ui().set({ crop: c }); useLayout.setState({ ax: c.cx, ay: c.cy }) }} onCommit={() => { useLayout.setState({ moving: false }); settle(ui().crop!) }} />
      <div className="dv-btns">
        <Button size="sm" icon={<Ruler size={14} />} className={level ? 'on' : ''} aria-pressed={level} title="Draw along something that should be level or upright" onClick={() => ui().set({ levelTool: !level })}>Draw level line</Button>
        <Button size="sm" disabled={busy} onClick={() => { setBusy(true); void autoStraighten().then((x) => { if (x !== null) straightenTo(x) }).finally(() => setBusy(false)) }}>{busy ? 'Working…' : 'Auto straighten'}</Button>
      </div>
      {level && <p className="dv-hint">Draw along a horizon or a wall. The photo turns to match.</p>}
      <div className="dv-row dv-icons">
        <IconButton label="Rotate left" keys="Cmd/Ctrl [" onClick={() => rotate90(-1)}><RotateCcwSquare size={16} /></IconButton>
        <IconButton label="Rotate right" keys="Cmd/Ctrl ]" onClick={() => rotate90(1)}><RotateCwSquare size={16} /></IconButton>
        <IconButton label="Flip horizontally" onClick={() => flip('h')}><FlipHorizontal2 size={16} /></IconButton>
        <IconButton label="Flip vertically" onClick={() => flip('v')}><FlipVertical2 size={16} /></IconButton>
      </div>
      <div className="dv-row"><span className="dv-lab">Guides</span><Select label="Crop guides" value={overlay} onChange={(v) => ui().set({ cropOverlay: v })} options={CROP_OVERLAYS.map((o) => ({ value: o, label: OVERLAY_NAME[o] }))} /></div>
      <div className="dv-foot"><Button variant="ghost" size="sm" onClick={() => { setCustom(false); setCrop({ ...fullCrop(), aspect: orig }) }}>Reset crop</Button><span /><Button size="sm" title="Esc" onClick={cancelCrop}>Cancel</Button><Button size="sm" variant="primary" title="Enter" onClick={() => setTool('crop')}>Apply crop</Button></div>
    </div>
  )
}
const SwapIcon = () => <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="1.5" y="6.5" width="9" height="6" rx="1" /><path d="M9 3.5h3a1 1 0 0 1 1 1v6" /></svg>
export { constrain }
