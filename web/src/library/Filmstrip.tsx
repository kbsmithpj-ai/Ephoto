import { memo, useEffect, useRef } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useLibrary } from '../state/library'
import { useMenu } from '../ui/kit'
import { photoMenu } from './photoMenu'
import { Thumb } from './Thumb'
import './library.css'

const Frame = memo(function Frame({ id, x, w, h, onOpen, onMenu }: { id: string; x: number; w: number; h: number; onOpen(id: string, e: React.MouseEvent): void; onMenu(e: React.MouseEvent, id: string): void }) {
  const p = useLibrary((s) => s.photos.get(id)), sel = useLibrary((s) => s.selection.has(id)), active = useLibrary((s) => s.activeId === id)
  if (!p) return null
  return <button type="button" tabIndex={-1} className={['fs-cell', sel && 'picked', active && 'act', p.flag === 'reject' && 'rejected'].filter(Boolean).join(' ')} style={{ transform: `translateX(${x}px)`, width: w, height: h }}
    aria-label={p.fileName} aria-current={active} title={p.fileName} onClick={(e) => onOpen(id, e)} onContextMenu={(e) => onMenu(e, id)}>
    <Thumb photo={p} size={256} />
    {(p.flag || p.rating > 0 || p.label || p.edited) && <span className="fs-meta">{p.flag && <i className={`fl ${p.flag}`} />}{p.label && <i className="lb" style={{ background: `var(--label-${p.label})` }} />}{p.rating > 0 && <b>{'★'.repeat(p.rating)}</b>}{p.edited && <i className="ed" />}</span>}
  </button>
})

/** Horizontal strip of the visible photos. Fills its parent's width; `height` is the whole strip. Cmd/Ctrl+click and Shift+click extend the selection. */
export function Filmstrip({ height = 84 }: { height?: number }) {
  const el = useRef<HTMLDivElement>(null)
  const visible = useLibrary((s) => s.visible), activeId = useLibrary((s) => s.activeId)
  const menu = useMenu()
  const h = height - 16, w = Math.round(h * 1.35)
  const v = useVirtualizer({ horizontal: true, count: visible.length, getScrollElement: () => el.current, estimateSize: () => w, gap: 4, overscan: 6, paddingStart: 8, paddingEnd: 8 })
  const first = useRef(true)
  useEffect(() => {
    const i = activeId ? visible.indexOf(activeId) : -1
    if (i >= 0) v.scrollToIndex(i, { align: 'center', behavior: first.current ? 'auto' : 'auto' })
    first.current = false
  }, [activeId, visible, v])
  const onOpen = (id: string, e: React.MouseEvent) => useLibrary.getState().select(id, e.shiftKey ? 'range' : e.metaKey || e.ctrlKey ? 'toggle' : 'single')
  return <div ref={el} className="fs" style={{ height }} role="group" aria-label="Filmstrip" onWheel={(e) => { if (!e.deltaX && el.current) el.current.scrollLeft += e.deltaY }}>
    <div style={{ width: v.getTotalSize(), height: h, position: 'relative' }}>{v.getVirtualItems().map((i) => <Frame key={visible[i.index]} id={visible[i.index]} x={i.start} w={w} h={h} onOpen={onOpen} onMenu={(e, id) => menu.open(e, photoMenu(id))} />)}</div>
    {menu.node}
  </div>
}
export default Filmstrip
