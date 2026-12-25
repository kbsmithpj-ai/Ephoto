import { memo, useEffect, useRef, useState } from 'react'
import { useDevelop } from '../../state/develop'
import type { HealOp } from '../../types/edits'
import { dev, ui } from '../actions'
import { localPt, type Pt } from '../geometry'
import { useDrag } from '../params'
import { deltaToSource, radiusToScreen, toScreen, toSource, toSourceClamped } from '../view'
import { cx } from '../../ui/kit'
import { useUi, useUiOf } from '../ui'
import { addHeal, centreOf, makeOp, mapHeal, moveOp, passes } from './heal'

/** Re-render when the picture moves under the overlay. */
export function useViewTick() {
  useUi((s) => s.view); useUi((s) => s.stage)
  useDevelop((s) => s.edit.crop); useDevelop((s) => s.edit.orient); useDevelop((s) => s.edit.transform); useDevelop((s) => s.edit.lens)
}
/** svg path through the points; a single point becomes a dot */
export const line = (pts: Pt[]) => pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('') + (pts.length === 1 ? 'h.01' : '')
export const outside = (p: Pt) => p.some((v) => v < 0 || v > 1)
export const moveTo = (p: Pt) => `translate(${p[0]} ${p[1]})`
const onScreen = (pts: Pt[]) => pts.map(toScreen).filter(Boolean) as Pt[]
const inPhoto = (pts: Pt[]) => pts.map(toSourceClamped).filter(Boolean) as Pt[]
/** brush outline: a dark halo under a light ring, and where the feather starts */
export const BrushRing = ({ r, feather }: { r: number; feather: number }) => <><circle r={Math.max(2, r)} className="o" /><circle r={Math.max(2, r)} />{feather > 0.05 && r > 8 && <circle r={r * (1 - feather)} className="f" />}</>
/** drop points that add nothing at the brush size */
function thin(pts: Pt[], min: number): Pt[] {
  const out = [pts[0]]
  for (const p of pts.slice(1, -1)) { const q = out[out.length - 1]; if (Math.hypot(p[0] - q[0], p[1] - q[1]) >= min) out.push(p) }
  if (pts.length > 1) out.push(pts[pts.length - 1])
  return out
}

export function HealOverlay() {
  useViewTick()
  const ref = useRef<HTMLDivElement>(null), ring = useRef<SVGGElement>(null)
  const { heal: { size, feather, mode }, blemish: { spots, region, drawing }, pins, hideHeals } = useUiOf('heal', 'blemish', 'pins', 'hideHeals')
  const [stroke, setStroke] = useState<Pt[] | null>(null), [box, setBox] = useState<[Pt, Pt] | null>(null), [inside, setInside] = useState(false), [src, setSrc] = useState<Pt | null>(null)
  const r = radiusToScreen(size)
  const follow = (e: PointerEvent | React.PointerEvent) => ring.current?.setAttribute('transform', moveTo(localPt(ref.current!, e)))
  useEffect(() => { if (mode !== 'clone') setSrc(null) }, [mode])

  const down = useDrag((e) => {
    const el = ref.current!, p0 = localPt(el, e)
    if (ui().blemish.drawing) {
      return {
        move: (ev) => setBox([p0, localPt(el, ev)]),
        up: (ev, moved) => {
          setBox(null)
          const p1 = localPt(el, ev)
          if (!moved) return
          const c = inPhoto([p0, [p1[0], p0[1]], p1, [p0[0], p1[1]]])
          if (c.length < 2) return
          const xs = c.map((q) => q[0]), ys = c.map((q) => q[1]), x = Math.min(...xs), y = Math.min(...ys)
          ui().patch('blemish', { region: { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }, drawing: false, spots: null })
        },
      }
    }
    const s0 = toSource(p0)
    if (!s0 || outside(s0)) return
    if (e.altKey) { setSrc(s0); return }
    if (ui().hideHeals) ui().set({ hideHeals: false })
    const { size: radius, mode: m } = ui().heal
    // Cmd/Ctrl-drag: pick the source by hand
    if ((e.metaKey || e.ctrlKey) && m !== 'fill') {
      const op = makeOp({ type: 'spot', x: s0[0], y: s0[1], r: radius })
      let to: Pt = s0
      return { move: (ev) => { const q = localPt(el, ev); to = toSourceClamped(q) ?? to; setStroke([p0, q]) }, up: () => { setStroke(null); addHeal({ ...op, source: { dx: to[0] - s0[0], dy: to[1] - s0[1] } }) } }
    }
    const pts: Pt[] = [p0]
    setStroke([p0])
    return {
      move(ev) { for (const c of ev.getCoalescedEvents?.() ?? [ev]) pts.push(localPt(el, c)); follow(ev); setStroke([...pts]) },
      up() {
        setStroke(null)
        const far = pts.some((p) => Math.hypot(p[0] - p0[0], p[1] - p0[1]) > Math.max(4, r * 0.35))
        const source = src ? { dx: src[0] - s0[0], dy: src[1] - s0[1] } : null
        if (!far) return addHeal(makeOp({ type: 'spot', x: s0[0], y: s0[1], r: radius }, { source }))
        const line = inPhoto(thin(pts, Math.max(1.5, r * 0.25)))
        if (line.length > 1) addHeal(makeOp({ type: 'stroke', pts: line.map(([x, y]) => [Number(x.toFixed(5)), Number(y.toFixed(5))]), r: radius }, { source }))
      },
    }
  })
  const sp = src && toScreen(src)
  const reg = region && onScreen([[region.x, region.y], [region.x + region.w, region.y], [region.x + region.w, region.y + region.h], [region.x, region.y + region.h]])
  return (
    <div ref={ref} className={cx('dv-ov heal', inside && 'in', drawing && 'region')} onPointerDown={down} onPointerMove={follow} onPointerEnter={(e) => { setInside(true); follow(e) }} onPointerLeave={() => setInside(false)}>
      <svg className="dv-svg">
        {reg && reg.length === 4 && <path d={line(reg) + 'Z'} className="dv-region" />}
        {pins && !hideHeals && !spots && <Pins />}
        {spots && <Candidates />}
        {stroke && <path d={line(stroke)} className="dv-paint" strokeWidth={r * 2} />}
        {box && <rect className="dv-region" x={Math.min(box[0][0], box[1][0])} y={Math.min(box[0][1], box[1][1])} width={Math.abs(box[1][0] - box[0][0])} height={Math.abs(box[1][1] - box[0][1])} />}
        {sp && <g className="dv-src" transform={moveTo(sp)}><circle r={Math.max(4, r)} /><path d="M-6 0H6M0 -6V6" /></g>}
        {!drawing && <g ref={ring} className="dv-ring"><BrushRing r={r} feather={feather} /></g>}
      </svg>
    </div>
  )
}

const Pins = memo(function Pins() {
  useViewTick()
  const heals = useDevelop((s) => s.edit.heals), active = useDevelop((s) => s.activeHealId)
  return <>{heals.map((h) => h.id !== active && <Pin key={h.id} h={h} />)}{heals.map((h) => h.id === active && <Active key={h.id} h={h} />)}</>
})
function Pin({ h }: { h: HealOp }) {
  const p = toScreen(centreOf(h))
  if (!p) return null
  return <g className={cx('dv-pin', !h.enabled && 'off')} transform={moveTo(p)} onPointerDown={(e) => { if (e.button || e.altKey) return; e.stopPropagation(); dev().set({ activeHealId: h.id }) }}><circle r={9} fill="transparent" /><circle r={h.origin === 'auto' ? 3 : 4.5} className="d" /></g>
}
function Active({ h }: { h: HealOp }) {
  const r = radiusToScreen(h.shape.r)
  const own: Pt[] = h.shape.type === 'spot' ? [[h.shape.x, h.shape.y]] : h.shape.pts, pts = onScreen(own)
  const c = centreOf(h)
  const drag = (label: string, moved: (dx: number, dy: number) => HealOp) => useDrag(() => ({
    move: (_ev, dx, dy) => {
      const [sx, sy] = deltaToSource(c, dx, dy)
      mapHeal(h.id, () => moved(sx, sy))
    },
    up: (_e, didMove) => { if (didMove) dev().commit(label) },
  }))
  const target = drag('Move heal', (dx, dy) => moveOp(h, dx, dy)), source = drag('Move heal source', (dx, dy) => ({ ...h, source: { dx: h.source!.dx + dx, dy: h.source!.dy + dy } }))
  const resize = useDrag((e) => {
    const el = (e.currentTarget as Element).closest('.dv-ov')!, p = toScreen(c)!
    return { move: (ev) => { const q = localPt(el, ev), d = Math.max(2, Math.hypot(q[0] - p[0], q[1] - p[1])); mapHeal(h.id, () => ({ ...h, shape: { ...h.shape, r: h.shape.r * (d / r) } as HealOp['shape'] })) }, up: () => dev().commit('Resize heal') }
  })
  if (!pts.length) return null
  const sPts = h.source && h.mode !== 'fill' ? onScreen(own.map(([x, y]) => [x + h.source!.dx, y + h.source!.dy])) : null
  const spot = h.shape.type === 'spot', a = pts[Math.floor(pts.length / 2)], b = sPts?.[Math.floor(sPts.length / 2)]
  const d = b ? Math.hypot(b[0] - a[0], b[1] - a[1]) : 0, trim = Math.min(r, d / 2)
  const outline = (p: Pt[], [cx, cy]: Pt, cls: string) => (spot ? <><circle cx={cx} cy={cy} r={Math.max(7, r)} fill="transparent" /><circle cx={cx} cy={cy} r={r} className="o" /><circle cx={cx} cy={cy} r={r} className={cls} /></>
    : <><path d={line(p)} style={{ strokeWidth: r * 2 }} className="fat" /><path d={line(p)} className={cls} /></>)
  return <g className="dv-active">
    {b && d > r * 1.2 && <line x1={b[0] + ((a[0] - b[0]) / d) * trim} y1={b[1] + ((a[1] - b[1]) / d) * trim} x2={a[0] + ((b[0] - a[0]) / d) * trim} y2={a[1] + ((b[1] - a[1]) / d) * trim} className="link" />}
    {sPts && b && <g className="src" onPointerDown={source}>{outline(sPts, b, 'dash')}</g>}
    <g className="tgt" onPointerDown={target}>{outline(pts, a, 'l')}</g>
    {spot && r > 9 && <circle className="grip" cx={a[0] + r * Math.SQRT1_2} cy={a[1] + r * Math.SQRT1_2} r={4} onPointerDown={resize}><title>Drag to resize</title></circle>}
  </g>
}

const Candidates = memo(function Candidates() {
  useViewTick()
  const b = useUi((s) => s.blemish)
  const toggle = (i: number) => { const x = new Set(b.excluded); x.has(i) ? x.delete(i) : x.add(i); ui().patch('blemish', { excluded: x }) }
  return <>{b.spots!.map((s, i) => {
    if (!passes(s, b.sensitivity)) return null
    const p = toScreen([s.x, s.y]); if (!p) return null
    const r = Math.max(6, radiusToScreen(s.r) * 1.15 + 2), off = b.excluded.has(i)
    return <g key={i} className={cx('dv-cand', off && 'off')} transform={moveTo(p)} onPointerDown={(e) => { if (e.button) return; e.stopPropagation(); toggle(i) }}>
      <circle r={r + 4} fill="transparent" /><circle r={r} className="o" /><circle r={r} />{off && <path d={`M${-r * 0.7} ${-r * 0.7}L${r * 0.7} ${r * 0.7}`} />}<title>{off ? 'Skipped. Click to include.' : 'Click to skip this spot'}</title></g>
  })}</>
})
