import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Copy, FileQuestion, SlidersHorizontal } from 'lucide-react'
import { useLibrary } from '../state/library'
import { useMenu } from '../ui/kit'
import { usePrefs } from '../shell/prefs'
import { endDrag, startDrag } from './dnd'
import { hit, justified, uniform, vertical, type GridLayout, type Row } from './layout'
import { photoMenu } from './photoMenu'
import { stem } from './format'
import { FlagButtons, Stars } from './marks'
import { Thumb, thumbSizeFor } from './Thumb'

const GAP = 10, PAD = 14, FOOTER = 24
/** survives leaving the library, so coming back from Develop lands where you were */
let savedOffset = 0
let layoutNow: GridLayout | null = null
let keyMoved = false

/** keyboard movement from the global shortcut handler */
export const gridNav = {
  horizontal(d: number, extend: boolean) { keyMoved = true; extend ? extendTo(neighbour(d)) : useLibrary.getState().step(d) },
  vertical(d: 1 | -1, extend: boolean) {
    const s = useLibrary.getState()
    if (!s.activeId || !layoutNow) return gridNav.horizontal(d, extend)
    const id = vertical(layoutNow, s.activeId, d); if (!id) return
    keyMoved = true; extend ? extendTo(id) : s.select(id)
  },
  page(d: 1 | -1) { for (let i = 0; i < 4; i++) gridNav.vertical(d, false) },
  edge(end: boolean) { const v = useLibrary.getState().visible; if (v.length) { keyMoved = true; useLibrary.getState().select(end ? v.at(-1)! : v[0]) } },
  show() { keyMoved = true },
}
const neighbour = (d: number) => { const s = useLibrary.getState(), i = s.activeId ? s.visible.indexOf(s.activeId) : -1; return s.visible[Math.max(0, Math.min(s.visible.length - 1, i + d))] ?? null }
let anchor: string | null = null
/** shift+arrow: the range runs from where shift was first held */
function extendTo(id: string | null) {
  if (!id) return
  const s = useLibrary.getState()
  if (!anchor || !s.selection.has(anchor) || s.selection.size < 2) anchor = s.activeId ?? id
  const a = s.visible.indexOf(anchor), b = s.visible.indexOf(id)
  s.setSelection(s.visible.slice(Math.min(a, b), Math.max(a, b) + 1), id)
}

function clickCell(e: React.MouseEvent, id: string) {
  const s = useLibrary.getState()
  if (e.shiftKey) return s.select(id, 'range')
  if (e.metaKey || e.ctrlKey) return s.select(id, 'toggle')
  // clicking inside a multi-selection picks the source photo; clicking it again keeps only that one
  if (s.selection.size > 1 && s.selection.has(id) && s.activeId !== id) return useLibrary.setState({ activeId: id })
  s.select(id)
}

const GridCell = memo(function GridCell({ id, x, w, h, onMenu }: { id: string; x: number; w: number; h: number; onMenu(e: React.MouseEvent, id: string): void }) {
  const p = useLibrary((s) => s.photos.get(id)), sel = useLibrary((s) => s.selection.has(id)), active = useLibrary((s) => s.activeId === id && s.selection.size > 1)
  if (!p) return null
  const a = p.aspect || 1.5, long = a >= 1 ? Math.min(w, h * a) : Math.min(h, w / a)
  const name = stem(p.fileName), cls = ['cell', sel && 'picked', active && 'act', p.flag === 'reject' && 'rejected', p.missing && 'missing', p.label && 'lab'].filter(Boolean).join(' ')
  return (
    <div className={cls} style={{ left: x, width: w, ['--c' as any]: p.label ? `var(--label-${p.label})` : undefined }} role="option" aria-selected={sel}
      aria-label={[p.fileName, p.rating && `${p.rating} stars`, p.flag && (p.flag === 'pick' ? 'picked' : 'rejected'), p.label && `${p.label} label`, p.edited && 'edited', p.missing && 'file missing'].filter(Boolean).join(', ')}
      draggable onDragStart={(e) => { const s = useLibrary.getState(); startDrag(e, s.selection.has(id) ? s.targets() : [id]) }} onDragEnd={endDrag}
      onClick={(e) => clickCell(e, id)} onDoubleClick={() => { const s = useLibrary.getState(); s.setSelection([id], id); s.setView('loupe') }} onContextMenu={(e) => onMenu(e, id)}>
      <div className="cell-img" style={{ height: h }}>
        <Thumb photo={p} size={thumbSizeFor(long)} />
        <div className="cell-quick"><FlagButtons photo={p} /></div>
        {(p.edited || p.masterId || p.missing) && <div className="cell-badges">
          {p.missing && <span title="The original file can’t be found"><FileQuestion size={12} /></span>}
          {p.masterId && <span title={p.copyName ?? 'Virtual copy'}><Copy size={11} /></span>}
          {p.edited && <span title="Edited"><SlidersHorizontal size={11} /></span>}
        </div>}
      </div>
      <div className="cell-foot">
        {p.flag && <span className={`fl ${p.flag}`} aria-hidden />}
        {w >= 118 && <span className="nm" title={p.path}>{p.copyName ? `${name} · ${p.copyName}` : name}{p.isRaw && w > 170 && <em>RAW</em>}</span>}
        <Stars photo={p} size={12} />
      </div>
    </div>
  )
})

const GridRow = memo(function GridRow({ row, top, onMenu }: { row: Row; top: number; onMenu(e: React.MouseEvent, id: string): void }) {
  return <div className="grid-row" style={{ transform: `translateY(${top}px)`, height: row.h }}>{row.cells.map((c) => <GridCell key={c.id} id={c.id} x={c.x} w={c.w} h={row.imgH} onMenu={onMenu} />)}</div>
})

export function Grid() {
  const scroller = useRef<HTMLDivElement>(null)
  const visible = useLibrary((s) => s.visible), photos = useLibrary((s) => s.photos), size = useLibrary((s) => s.thumbSize), activeId = useLibrary((s) => s.activeId)
  const style = usePrefs((s) => s.grid)
  const [width, setWidth] = useState(0)
  const [band, setBand] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const menu = useMenu()

  useLayoutEffect(() => {
    const el = scroller.current!
    const ro = new ResizeObserver(() => setWidth(Math.max(200, el.clientWidth - PAD * 2)))
    setWidth(Math.max(200, el.clientWidth - PAD * 2)); ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // a metadata change makes a new photo map but rarely moves anything: keep the layout object unless shapes changed
  const last = useRef<{ key: string; l: GridLayout } | null>(null)
  const layout = useMemo(() => {
    const o = { width: width || 800, size, gap: GAP, footer: FOOTER }
    let key = `${style}|${o.width}|${size}`
    const items = visible.map((id) => { const aspect = Math.round((photos.get(id)?.aspect || 1.5) * 100) / 100; return { id, aspect } })
    if (last.current?.key.startsWith(key + '|')) {
      const sig = key + '|' + items.map((i) => i.id + i.aspect).join()
      if (sig === last.current.key) return last.current.l
      key = sig
    } else key = key + '|' + items.map((i) => i.id + i.aspect).join()
    const l = style === 'uniform' ? uniform(items, o) : justified(items, o)
    last.current = { key, l }
    return l
  }, [visible, photos, size, width, style])
  layoutNow = layout

  const v = useVirtualizer({
    count: layout.rows.length, getScrollElement: () => scroller.current, estimateSize: (i) => layout.rows[i].h, gap: GAP, overscan: 4,
    paddingStart: PAD, paddingEnd: PAD * 2, initialOffset: savedOffset, scrollPaddingStart: PAD, scrollPaddingEnd: PAD,
  })
  // relayout (size slider, window resize, panel toggle): keep the photo at the top of the view where it was
  const topId = useRef<string | null>(null)
  const prev = useRef(layout)
  useLayoutEffect(() => {
    if (prev.current === layout) return
    const el = scroller.current!, s = useLibrary.getState()
    v.measure()
    const before = prev.current; prev.current = layout
    const inView = (id: string | null) => { const r = id ? before.rowOf.get(id) : undefined; if (r === undefined) return false; const y = before.rows[r].y + PAD - el.scrollTop; return y > -before.rows[r].h && y < el.clientHeight }
    const keep = inView(s.activeId) ? s.activeId! : topId.current
    const a = keep ? before.rowOf.get(keep) : undefined, b = keep ? layout.rowOf.get(keep) : undefined
    if (el.scrollTop > 0 && a !== undefined && b !== undefined) el.scrollTop += layout.rows[b].y - before.rows[a].y
  }, [layout, v])

  const source = useLibrary((s) => s.source), filter = useLibrary((s) => s.filter), sort = useLibrary((s) => s.sort)
  const mounted = useRef(false)
  useEffect(() => { if (mounted.current) scroller.current!.scrollTop = 0 }, [source, filter, sort])
  useEffect(() => {
    // coming back from loupe/develop: the photo you ended on should be on screen
    const id = useLibrary.getState().activeId, r = id ? layout.rowOf.get(id) : undefined
    if (r !== undefined && width) v.scrollToIndex(r, { align: 'auto' })
    if (width) mounted.current = true
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [width > 0])
  useEffect(() => {
    if (!keyMoved) return
    keyMoved = false
    const r = activeId ? layout.rowOf.get(activeId) : undefined
    if (r !== undefined) v.scrollToIndex(r, { align: 'auto' })
  }, [activeId, layout, v])

  const items = v.getVirtualItems()
  const onScroll = () => { const el = scroller.current!; savedOffset = el.scrollTop; const i = items.find((i) => i.end > el.scrollTop + 4); topId.current = i ? layout.rows[i.index]?.cells[0].id ?? null : null }
  const onMenu = useCallback((e: React.MouseEvent, id: string) => { const s = useLibrary.getState(); if (!s.selection.has(id)) s.select(id); menu.open(e, photoMenu(id)) }, [menu.open])

  /** rubber band: starts on empty space (between photos, margins), scrolls at the edges */
  const down = (e: React.PointerEvent) => {
    const el = scroller.current!
    if (e.button !== 0 || (e.target as Element).closest('.cell') || e.nativeEvent.offsetX > el.clientWidth) return
    e.preventDefault(); (document.activeElement as HTMLElement)?.blur?.()
    const s = useLibrary.getState(), add = e.shiftKey || e.metaKey || e.ctrlKey, base = add ? [...s.selection] : []
    const box = el.getBoundingClientRect(), at = (cx: number, cy: number) => ({ x: cx - box.left - PAD, y: cy - box.top + el.scrollTop - PAD })
    const start = at(e.clientX, e.clientY)
    let cx = e.clientX, cy = e.clientY, moved = false, raf = 0
    const tick = () => {
      const dy = cy < box.top + 30 ? cy - box.top - 30 : cy > box.bottom - 30 ? cy - box.bottom + 30 : 0
      if (dy) el.scrollTop += dy / 3
      const p = at(cx, cy), r = { x0: start.x, y0: start.y, x1: p.x, y1: p.y }
      setBand(r)
      const ids = [...new Set([...base, ...hit(layout, r)])], cur = useLibrary.getState().selection
      if (ids.length !== cur.size || ids.some((i) => !cur.has(i))) useLibrary.getState().setSelection(ids, ids.at(-1))
      raf = requestAnimationFrame(tick)
    }
    const move = (ev: PointerEvent) => { cx = ev.clientX; cy = ev.clientY; if (!moved && Math.hypot(cx - e.clientX, cy - e.clientY) > 4) { moved = true; tick() } }
    const up = () => { cancelAnimationFrame(raf); removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); setBand(null); if (!moved && !add) useLibrary.getState().selectNone() }
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up)
  }

  return (
    <div className="grid" ref={scroller} onScroll={onScroll} onPointerDown={down} role="listbox" aria-multiselectable aria-label="Photos" tabIndex={-1}>
      <div className="grid-in" style={{ height: v.getTotalSize(), marginInline: PAD }}>
        {width > 0 && items.map((i) => layout.rows[i.index] && <GridRow key={i.key} row={layout.rows[i.index]} top={i.start} onMenu={onMenu} />)}
        {band && <div className="band" style={{ left: Math.min(band.x0, band.x1), top: Math.min(band.y0, band.y1) + PAD, width: Math.abs(band.x1 - band.x0), height: Math.abs(band.y1 - band.y0) }} />}
      </div>
      {menu.node}
    </div>
  )
}
