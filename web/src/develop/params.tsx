/** Controls bound to one field of the edit. Each subscribes to its own number only, so a slider tick re-renders one row. */
import { useRef } from 'react'
import type { ReactNode } from 'react'
import { ChevronRight, Eye } from 'lucide-react'
import { useDevelop } from '../state/develop'
import type { SectionKey } from '../types/edits'
import { cx, listen, percent, Slider, Toggle, useMenu, type SliderProps } from '../ui/kit'
import { DEFAULTS, dev, get, patch, pick, resetSections, sectionModified, ui } from './actions'
import { useUi } from './ui'

export const signed = (v: number, dec = 0) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(dec)
export const cap = (s: string) => s[0].toUpperCase() + s.slice(1)

export const TINT_TRACK = 'linear-gradient(90deg,#4f9a57,#777,#b65aa6)', HUE_TRACK = 'linear-gradient(90deg,#c44,#cc4,#4c4,#4cc,#44c,#c4c,#c44)'

interface ParamProps {
  /** dotted path into EditParams; its last part is the label, unless one is given */
  p: string
  label?: string; min?: number; max?: number; step?: number; def?: number
  track?: string; format?: (v: number) => string; title?: string; disabled?: boolean
  /** drag state, used for live helper views */
  onActive?(on: boolean): void
  /** history entry name when the row label is ambiguous on its own */
  name?: string
}
export function Param({ p, label = cap(p.split('.').at(-1)!), min = -100, max = 100, step = 1, def, track, format, title, disabled, onActive, name }: ParamProps) {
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

/** a Param that runs from 0 to 100 */
export const Percent = (o: ParamProps) => <Param min={0} max={100} {...o} />
export const LookStrength = () => <Param p="look.amount" label="Look strength" min={0} max={200} def={100} format={percent} />
/** a slider in percent for a value kept as 0..1 */
export const Fraction = ({ value, onChange, ...o }: Omit<SliderProps, 'min' | 'max'> & { min?: number }) =>
  <Slider min={0} max={100} value={Math.round(value * 100)} onChange={(v) => onChange(v / 100)} {...o} />

/** Call back once when the pointer is let go anywhere, or the window loses focus. */
export function onRelease(done: () => void) {
  const up = () => { stop(); done() }, stop = listen(globalThis, { pointerup: up, blur: up })
}
const sectionsAll = (open: boolean) => Object.fromEntries(Object.keys(ui().sections).map((k) => [k, open]))

/** Collapsible section wired to one or more edit sections: modified dot, reset, press-and-hold to compare, solo mode. */
export function EditSection({ id, title, keys, children, actions }: { id: string; title: string; keys: SectionKey[]; children: ReactNode; actions?: ReactNode }) {
  const open = useUi((s) => !!s.sections[id])
  const modified = useDevelop((s) => sectionModified(s.edit, keys))
  const menu = useMenu()
  const toggle = (alt: boolean) => {
    const { solo, sections } = ui()
    ui().set({ sections: { ...(solo !== alt ? sectionsAll(false) : sections), [id]: !open } })
  }
  const hold = () => { ui().set({ preview: { ...dev().edit, ...pick(DEFAULTS, keys) } }); onRelease(() => ui().set({ preview: null })) }
  return (
    <section className={cx('sec', open && 'open')}>
      <header onContextMenu={(e) => menu.open(e, [
        { label: 'Only one section open at a time', checked: ui().solo, onSelect: () => ui().set({ solo: !ui().solo, sections: { ...sectionsAll(false), [id]: true } }) },
        { label: 'Expand all', onSelect: () => ui().set({ solo: false, sections: sectionsAll(true) }) },
        { label: 'Collapse all', onSelect: () => ui().set({ sections: sectionsAll(false) }) },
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

export const Row = ({ label, children }: { label: ReactNode; children: ReactNode }) => <div className="dv-row"><span className="dv-lab">{label}</span>{children}</div>
export function SubHead({ children, right }: { children: ReactNode; right?: ReactNode }) { return <div className="dv-sub"><span>{children}</span>{right}</div> }

/** Pointer drag, followed anywhere on screen. Returns the onPointerDown handler. A drag ends without effect when another photo opens under it. */
export const useDrag = (start: (e: React.PointerEvent) => null | void | { move(ev: PointerEvent, dx: number, dy: number): void; up?(ev: PointerEvent, moved: boolean): void }) => (e: React.PointerEvent) => {
  if (e.button !== 0) return
  const h = start(e)
  if (!h) return
  e.preventDefault(); e.stopPropagation()
  const x = e.clientX, y = e.clientY, id = e.pointerId, { photoId } = dev()
  let moved = false
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== id || dev().photoId !== photoId) return
    moved ||= Math.hypot(ev.clientX - x, ev.clientY - y) > 2
    if (moved) h.move(ev, ev.clientX - x, ev.clientY - y)
  }
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== id) return
    stop()
    if (dev().photoId === photoId) h.up?.(ev, moved)
  }
  const stop = listen(globalThis, { pointermove: move, pointerup: up, pointercancel: up })
}
