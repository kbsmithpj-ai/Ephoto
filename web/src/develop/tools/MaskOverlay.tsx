import { useEffect, useRef, useState } from 'react'
import { useDevelop } from '../../state/develop'
import type { BrushStroke, Mask, MaskComponent, MaskShape } from '../../types/edits'
import { cx, drag } from '../../ui/kit'
import { addMask, dev, mapComponent, mapMask, newComponent, shapeName, ui } from '../actions'
import { localPt, rot, type Pt } from '../geometry'
import { useDrag } from '../params'
import { deltaToSource, longEdge, radiusToScreen, session, toScreen, toSource } from '../view'
import { useUi } from '../ui'
import { BrushRing, line, moveTo, outside, useViewTick } from './HealOverlay'

type Shape<T> = Extract<MaskShape, { type: T }>

/** Attach a new shape to the mask the user is building, or start a new mask with it. */
export function placeShape(shape: MaskShape, commit = true): { maskId: string; compId: string } {
  const d = ui().drawing, m = d?.maskId ? dev().edit.masks.find((x) => x.id === d.maskId) : undefined
  if (!m) { const n = addMask(shape, undefined, undefined, commit); return { maskId: n.id, compId: n.components[0].id } }
  const c = newComponent(shape, d!.op)
  mapMask(m.id, (x) => ({ ...x, components: [...x.components, c] }), commit ? `${{ add: 'Add', subtract: 'Subtract', intersect: 'Intersect with' }[c.op]} ${shapeName(shape).toLowerCase()}` : undefined)
  ui().set({ activeComponentId: c.id })
  return { maskId: m.id, compId: c.id }
}
let peekT: ReturnType<typeof setTimeout> | undefined
/** Flash the overlay so it is clear what a new mask covers. */
export function peek(ms = 1300) { clearTimeout(peekT); ui().set({ maskPeek: true }); peekT = setTimeout(() => ui().set({ maskPeek: false }), ms) }

export function MaskOverlay() {
  useViewTick()
  const ref = useRef<HTMLDivElement>(null)
  const drawing = useUi((s) => s.drawing), masks = useDevelop((s) => s.edit.masks), active = useDevelop((s) => s.activeMaskId), comp = useUi((s) => s.activeComponentId)
  const m = masks.find((x) => x.id === active)
  const down = useDrag((e) => {
    if (!drawing || drawing.kind === 'brush') return
    const el = ref.current!, p0 = localPt(el, e), s0 = toSource(p0)
    if (!s0) return
    if (drawing.kind === 'object') { if (outside(s0)) return; placeShape({ type: 'ai', kind: 'object', point: [Number(s0[0].toFixed(4)), Number(s0[1].toFixed(4))] }); ui().set({ drawing: null }); peek(4000); return }
    if (drawing.kind === 'color') {
      const k = ui().stage.dpr, c = session?.pick(p0[0] * k, p0[1] * k)?.linear
      if (!c) return
      // Shift adds another color to the range being built
      const cur = m?.components.find((x) => x.id === comp && x.shape.type === 'color')
      if (e.shiftKey && m && cur) mapComponent(m.id, cur.id, (x) => { const s = x.shape as Shape<'color'>; return { ...x, shape: { ...s, samples: [...s.samples, c].slice(-5) } } }, 'Add color sample')
      else { const r = placeShape({ type: 'color', samples: [c], tolerance: 0.35 }); ui().set({ drawing: { ...drawing, maskId: r.maskId } }) }
      peek(); if (!e.shiftKey) ui().set({ drawing: null })
      return
    }
    let ids: { maskId: string; compId: string } | null = null
    const { width: W, height: H } = dev().info!, L = longEdge()
    return {
      move(ev) {
        let p1 = localPt(el, ev)
        if (ev.shiftKey && drawing.kind === 'linear') { const dx = p1[0] - p0[0], dy = p1[1] - p0[1], a = Math.round(Math.atan2(dy, dx) / (Math.PI / 12)) * (Math.PI / 12), d = Math.hypot(dx, dy); p1 = [p0[0] + Math.cos(a) * d, p0[1] + Math.sin(a) * d] }
        const s1 = toSource(p1); if (!s1) return
        const sx = toSource([p1[0], p0[1]]) ?? s1, sy = toSource([p0[0], p1[1]]) ?? s1
        const len = (a: Pt) => Math.max(0.004, Math.hypot((a[0] - s0[0]) * W, (a[1] - s0[1]) * H) / L)
        const shape: MaskShape = drawing.kind === 'linear' ? { type: 'linear', x0: s0[0], y0: s0[1], x1: s1[0], y1: s1[1] }
          : { type: 'radial', cx: s0[0], cy: s0[1], rx: len(ev.shiftKey ? s1 : sx), ry: len(ev.shiftKey ? s1 : sy), angle: (Math.atan2((sx[1] - s0[1]) * H, (sx[0] - s0[0]) * W) * 180) / Math.PI, feather: 0.5 }
        if (!ids) { ids = placeShape(shape, false); ui().set({ maskPeek: true }) } else mapComponent(ids.maskId, ids.compId, (c) => ({ ...c, shape }))
      },
      up() { if (ids) { dev().commit(drawing.kind === 'linear' ? 'Draw linear gradient' : 'Draw radial gradient'); ui().set({ drawing: null }); peek(900) } },
    }
  })
  return (
    <div ref={ref} className={cx('dv-ov mask', drawing && `d-${drawing.kind}`)} onPointerDown={down}>
      {drawing?.kind === 'brush' && <Brush host={ref} />}
      <svg className="dv-svg">
        {!drawing && masks.map((x) => x.id !== active && <MaskPin key={x.id} m={x} />)}
        {m && drawing?.kind !== 'brush' && m.components.map((c) => <Handles key={c.id} m={m} c={c} on={c.id === comp || m.components.length === 1} />)}
      </svg>
    </div>
  )
}

function anchor(m: Mask): Pt | null {
  const s = m.components[0]?.shape
  if (!s) return null
  if (s.type === 'linear') return [(s.x0 + s.x1) / 2, (s.y0 + s.y1) / 2]
  if (s.type === 'radial') return [s.cx, s.cy]
  if (s.type === 'brush') { const p = s.strokes[0]?.pts; return p?.length ? [p[0], p[1]] : null }
  return s.type === 'ai' ? s.point ?? null : null
}
function MaskPin({ m }: { m: Mask }) {
  const a = anchor(m), p = a && toScreen(a)
  if (!p) return null
  return <g className="dv-pin" transform={moveTo(p)} onPointerDown={(e) => { if (e.button) return; e.stopPropagation(); dev().set({ activeMaskId: m.id }); ui().set({ activeComponentId: m.components[0]?.id ?? null }) }}><circle r={11} fill="transparent" /><circle r={5} className="d" /><title>{m.name}</title></g>
}

interface HandleProps<T> { m: Mask; c: MaskComponent; s: Shape<T>; on: boolean }
function Handles(p: Omit<HandleProps<'linear'>, 's'>) {
  const s = p.c.shape
  return s.type === 'linear' ? <Linear {...p} s={s} /> : s.type === 'radial' ? <Radial {...p} s={s} /> : null
}
const useShapeDrag = <S extends MaskShape>(m: Mask, c: MaskComponent, at: () => Pt, fn: (d: Pt, ev: PointerEvent, cur: Pt) => S) => useDrag((e) => {
  ui().set({ activeComponentId: c.id })
  const el = (e.currentTarget as Element).closest('.dv-ov')!, a = at()
  return { move: (ev, dx, dy) => { const shape = fn(deltaToSource(a, dx, dy), ev, toSource(localPt(el, ev)) ?? a); mapComponent(m.id, c.id, (x) => ({ ...x, shape })) }, up: (_e, moved) => { if (moved) dev().commit('Adjust mask shape') } }
})

function Linear({ m, c, s, on }: HandleProps<'linear'>) {
  const a = toScreen([s.x0, s.y0]), b = toScreen([s.x1, s.y1])
  const mid: Pt = [(s.x0 + s.x1) / 2, (s.y0 + s.y1) / 2]
  const move = useShapeDrag(m, c, () => mid, ([dx, dy]) => ({ ...s, x0: s.x0 + dx, y0: s.y0 + dy, x1: s.x1 + dx, y1: s.y1 + dy }))
  const d0 = useShapeDrag(m, c, () => [s.x0, s.y0], ([dx, dy]) => ({ ...s, x0: s.x0 + dx, y0: s.y0 + dy }))
  const d1 = useShapeDrag(m, c, () => [s.x1, s.y1], ([dx, dy]) => ({ ...s, x1: s.x1 + dx, y1: s.y1 + dy }))
  if (!a || !b) return null
  const dx = b[0] - a[0], dy = b[1] - a[1], n = Math.hypot(dx, dy) || 1, nx = (-dy / n) * 4000, ny = (dx / n) * 4000
  const bar = (p: Pt) => `M${p[0] - nx} ${p[1] - ny}L${p[0] + nx} ${p[1] + ny}`
  const c0: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
  const parts = [{ at: a, down: d0, l: 'l', hd: 'hd full', r: 5, tip: 'Full effect on this side' }, { at: b, down: d1, l: 'l', hd: 'hd', r: 5, tip: 'No effect past this line' }, { at: c0, down: move, l: 'l dash', hd: 'hd mid', r: 6, tip: 'Drag to move' }]
  return <g className={cx('dv-grad', on && 'on')}>
    {parts.map((q) => <path key={q.hd} d={bar(q.at)} className="hit" onPointerDown={q.down} />)}
    {parts.map((q) => <path key={q.hd} d={bar(q.at)} className={q.l} />)}<path d={`M${a[0]} ${a[1]}L${b[0]} ${b[1]}`} className="l thin" />
    {parts.map((q) => <circle key={q.hd} cx={q.at[0]} cy={q.at[1]} r={q.r} className={q.hd} onPointerDown={q.down}><title>{q.tip}</title></circle>)}
  </g>
}

function Radial({ m, c, s, on }: HandleProps<'radial'>) {
  const { width: W, height: H } = dev().info!, L = longEdge()
  /** ellipse-local units (fractions of long edge) -> source */
  const at = (x: number, y: number): Pt => { const [u, v] = rot(x, y, s.angle); return [s.cx + (u * L) / W, s.cy + (v * L) / H] }
  const inv = (p: Pt): Pt => rot(((p[0] - s.cx) * W) / L, ((p[1] - s.cy) * H) / L, -s.angle)
  const ring = (k: number) => { const p: Pt[] = []; for (let i = 0; i <= 64; i++) { const t = (i / 64) * Math.PI * 2, q = toScreen(at(Math.cos(t) * s.rx * k, Math.sin(t) * s.ry * k)); if (q) p.push(q) } return p.length > 2 ? line(p) + 'Z' : '' }
  const centre = (): Pt => [s.cx, s.cy]
  const move = useShapeDrag(m, c, centre, ([dx, dy]) => ({ ...s, cx: s.cx + dx, cy: s.cy + dy }))
  const resize = (a: 'rx' | 'ry', b: 'rx' | 'ry') => useShapeDrag(m, c, centre, (_d, ev, cur) => { const v = Math.max(0.004, Math.abs(inv(cur)[a === 'rx' ? 0 : 1])); return { ...s, [a]: v, [b]: ev.shiftKey ? (v * s[b]) / s[a] : s[b] } })
  const rx = resize('rx', 'ry'), ry = resize('ry', 'rx')
  const turn = useShapeDrag(m, c, centre, (_d, ev, cur) => { let a = (Math.atan2((cur[1] - s.cy) * H, (cur[0] - s.cx) * W) * 180) / Math.PI + 90; if (ev.shiftKey) a = Math.round(a / 15) * 15; return { ...s, angle: ((a + 540) % 360) - 180 } })
  const cp = toScreen(centre())
  if (!cp) return null
  const e = [at(s.rx, 0), at(-s.rx, 0), at(0, s.ry), at(0, -s.ry)].map(toScreen), top = e[3]
  const len = top ? Math.hypot(top[0] - cp[0], top[1] - cp[1]) || 1 : 1, rh: Pt | null = top && [top[0] + ((top[0] - cp[0]) / len) * 24, top[1] + ((top[1] - cp[1]) / len) * 24]
  return <g className={cx('dv-grad', on && 'on')}>
    <path d={ring(1)} className="area" onPointerDown={move} /><path d={ring(1)} className="l" />{s.feather > 0.02 && on && <path d={ring(1 - s.feather)} className="l dash" />}
    {on && <>
      {rh && top && <><path d={`M${top[0]} ${top[1]}L${rh[0]} ${rh[1]}`} className="l thin" /><circle cx={rh[0]} cy={rh[1]} r={5} className="hd turn" onPointerDown={turn}><title>Drag to rotate</title></circle></>}
      {e.map((q, i) => q && <circle key={i} cx={q[0]} cy={q[1]} r={5} className="hd" onPointerDown={i < 2 ? rx : ry}><title>Drag to resize. Shift keeps the shape.</title></circle>)}
    </>}
    <circle cx={cp[0]} cy={cp[1]} r={on ? 5 : 4} className="hd mid" onPointerDown={move} />
  </g>
}

/** last painted point, so Shift-click can draw a straight line from it */
let lastPt: Pt | null = null
function Brush({ host }: { host: React.RefObject<HTMLDivElement | null> }) {
  const b = useUi((s) => s.brush), alt = useUi((s) => s.altHeld), ring = useRef<SVGGElement>(null), [inside, setInside] = useState(false)
  const erase = b.erase !== alt, r = radiusToScreen(b.size)
  useEffect(() => {
    const el = host.current!
    const follow = (e: PointerEvent) => { ring.current?.setAttribute('transform', moveTo(localPt(el, e))); setInside(true) }
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return
      e.preventDefault(); e.stopPropagation(); el.setPointerCapture(e.pointerId)
      const d = ui().drawing
      if (!d) return
      const { size, feather, flow, erase } = ui().brush, off = erase !== e.altKey
      const press = (ev: PointerEvent) => (ev.pointerType === 'pen' ? Math.max(0.05, Number(ev.pressure.toFixed(2))) : 1)
      // paint into the brush component being edited, or start one
      let m = dev().edit.masks.find((x) => x.id === (d.maskId ?? dev().activeMaskId)), c = m?.components.find((x) => x.id === ui().activeComponentId && x.shape.type === 'brush')
      if (d.op !== 'add' && c && c.op !== d.op) c = undefined
      if (!c) {
        if (off && !m) return
        const ids = placeShape({ type: 'brush', strokes: [] }, false)
        ui().set({ drawing: { ...d, maskId: ids.maskId } })
        m = dev().edit.masks.find((x) => x.id === ids.maskId)!; c = m.components.find((x) => x.id === ids.compId)!
      }
      const mid = m!.id, cid = c.id, pts: number[] = [], step = Math.max(0.6, radiusToScreen(size) * 0.12)
      let last: Pt = [-1e4, -1e4], raf = 0, n = 0
      const add = (ev: PointerEvent, force = false) => {
        const p = localPt(el, ev)
        if (!force && Math.hypot(p[0] - last[0], p[1] - last[1]) < step) return
        const s = toSource(p); if (!s) return
        last = p; lastPt = s
        pts.push(Number(s[0].toFixed(5)), Number(s[1].toFixed(5)), press(ev))
      }
      if (e.shiftKey && lastPt) pts.push(lastPt[0], lastPt[1], 1)
      add(e, true)
      const prev = (c.shape as Shape<'brush'>).strokes
      const push = () => {
        raf = 0
        if (pts.length === n) return
        n = pts.length
        const stroke: BrushStroke = { pts: pts.slice(), r: size, feather, flow, erase: off }
        mapComponent(mid, cid, (w) => ({ ...w, shape: { type: 'brush', strokes: [...prev, stroke] } }))
      }
      push(); ui().set({ maskPeek: true })
      drag(el, (ev) => { for (const q of ev.getCoalescedEvents?.() ?? [ev]) add(q); raf ||= requestAnimationFrame(push) },
        () => { cancelAnimationFrame(raf); push(); dev().commit(off ? 'Erase from mask' : 'Paint mask'); peek(900) })
    }
    const ac = new AbortController(), { signal } = ac
    el.addEventListener('pointermove', follow, { signal }); el.addEventListener('pointerleave', () => setInside(false), { signal }); el.addEventListener('pointerdown', down, { signal })
    return () => ac.abort()
  }, [])
  return <svg className="dv-svg"><g ref={ring} className={cx('dv-ring', erase && 'erase')} style={{ opacity: inside ? 1 : 0 }}><BrushRing r={r} feather={b.feather} /><path d={erase ? 'M-4 0H4' : 'M-4 0H4M0 -4V4'} /></g></svg>
}
