/** Controls bound to one field of the edit. Each subscribes to its own number only, so a slider tick re-renders one row. */
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChevronRight, Eye } from 'lucide-react'
import { useDevelop } from '../state/develop'
import type { SectionKey } from '../types/edits'
import { defaultEdit } from '../types/edits'
import { Slider, Toggle, useMenu } from '../ui/kit'
import { DEFAULTS, dev, get, patch, resetSections, sectionModified, ui } from './actions'
import { useUi } from './ui'

export const signed = (v: number, dec = 0) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(dec)

export interface ParamProps {
  /** dotted path into EditParams */
  p: string
  label: string; min?: number; max?: number; step?: number; def?: number
  track?: string; format?: (v: number) => string; title?: string; disabled?: boolean
  /** drag state, used for live helper views */
  onActive?(on: boolean): void
  /** history entry name when the row label is ambiguous on its own */
  name?: string
}
export function Param({ p, label, min = -100, max = 100, step = 1, def, track, format, title, disabled, onActive, name }: ParamProps) {
  const value = useDevelop((s) => get(s.edit, p) as number)
  const active = useRef(false)
  const dec = step < 1 ? Math.ceil(-Math.log10(step)) : 0
  return <Slider label={label} value={value} min={min} max={max} step={step} defaultValue={def ?? (get(DEFAULTS, p) as number)} track={track} format={format} title={title} disabled={disabled}
    onChange={(v) => { if (!active.current) { active.current = true; onActive?.(true) } patch(p, v, name ?? label, false) }}
    onCommit={(v) => { if (active.current) onActive?.(false); active.current = false; dev().commit(`${name ?? label} ${format ? format(v) : min < 0 ? signed(v, dec) : v.toFixed(dec)}`) }} />
}
export function ParamToggle({ p, label }: { p: string; label: string }) {
  const v = useDevelop((s) => get(s.edit, p) as boolean)
  return <Toggle label={label} checked={v} onChange={(x) => patch(p, x, `${label} ${x ? 'on' : 'off'}`, true)} />
}

/** Collapsible section wired to one or more edit sections: modified dot, reset, press-and-hold to compare, solo mode. */
export function EditSection({ id, title, keys, children, actions }: { id: string; title: string; keys: SectionKey[]; children: ReactNode; actions?: ReactNode }) {
  const open = useUi((s) => !!s.sections[id])
  const modified = useDevelop((s) => sectionModified(s.edit, keys))
  const menu = useMenu()
  const toggle = (alt: boolean) => {
    const { solo, sections } = ui()
    const others = solo !== alt ? Object.fromEntries(Object.keys(sections).map((k) => [k, false])) : sections
    ui().set({ sections: { ...others, [id]: !open } })
  }
  const hold = () => {
    const d = defaultEdit(), e = { ...dev().edit }
    for (const k of keys) (e as any)[k] = (d as any)[k]
    ui().set({ preview: e })
    const up = () => { ui().set({ preview: null }); removeEventListener('pointerup', up); removeEventListener('blur', up) }
    addEventListener('pointerup', up); addEventListener('blur', up)
  }
  return (
    <section className={open ? 'sec open' : 'sec'}>
      <header onContextMenu={(e) => menu.open(e, [
        { label: 'Only one section open at a time', checked: ui().solo, onSelect: () => ui().set({ solo: !ui().solo, sections: { ...Object.fromEntries(Object.keys(ui().sections).map((k) => [k, false])), [id]: true } }) },
        { label: 'Expand all', onSelect: () => ui().set({ solo: false, sections: Object.fromEntries(Object.keys(ui().sections).map((k) => [k, true])) }) },
        { label: 'Collapse all', onSelect: () => ui().set({ sections: Object.fromEntries(Object.keys(ui().sections).map((k) => [k, false])) }) },
        'sep',
        { label: `Copy ${title.toLowerCase()} settings`, onSelect: () => dev().copy(keys) },
        { label: `Reset ${title.toLowerCase()}`, disabled: !modified, onSelect: () => resetSections(keys, title) },
      ])}>
        <button type="button" className="sec-h" aria-expanded={open} title="Right-click for more. Alt-click opens only this one." onClick={(e) => toggle(e.altKey)}><ChevronRight size={13} />{title}{modified && <em aria-label="modified" />}</button>
        {modified && <button type="button" className="sec-reset dv-eye" title="Hold to see the photo without this section" aria-label={`Hold to hide ${title.toLowerCase()}`} onPointerDown={hold}><Eye size={14} /></button>}
        {modified && <button type="button" className="sec-reset" onClick={() => resetSections(keys, title)}>Reset</button>}
        {actions}
      </header>
      {open && <div className="sec-b">{children}</div>}
      {menu.node}
    </section>
  )
}

export function SubHead({ children, right }: { children: ReactNode; right?: ReactNode }) { return <div className="dv-sub"><span>{children}</span>{right}</div> }

/** Element size, tracked. */
export function useSize<T extends HTMLElement>(): [React.RefObject<T | null>, { w: number; h: number }] {
  const ref = useRef<T>(null)
  const [s, set] = useState({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current!, ro = new ResizeObserver(() => set({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el); set({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])
  return [ref, s]
}

/** Pointer drag with capture. Returns the onPointerDown handler. */
export function useDrag(start: (e: React.PointerEvent) => null | void | { move(ev: PointerEvent, dx: number, dy: number): void; up?(ev: PointerEvent, moved: boolean): void }) {
  return useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return
    const h = start(e)
    if (!h) return
    e.preventDefault(); e.stopPropagation()
    const x = e.clientX, y = e.clientY, id = e.pointerId
    let moved = false
    const move = (ev: PointerEvent) => { if (ev.pointerId !== id) return; moved ||= Math.hypot(ev.clientX - x, ev.clientY - y) > 2; if (moved) h.move(ev, ev.clientX - x, ev.clientY - y) }
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up)
      h.up?.(ev, moved)
    }
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up)
  }, [start])
}
