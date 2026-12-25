import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight, X } from 'lucide-react'
import { useToasts, toast } from './toast'
import './kit.css'

export const MAC = /Mac|iPhone|iPad/.test(navigator.platform)
export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')

export const percent = (v: number) => `${v}%`

/** listen to several events at once; returns a function that ends it for all of them */
export function listen(on: EventTarget, handlers: Record<string, (e: any) => void>, how?: AddEventListenerOptions) {
  const ac = new AbortController()
  for (const [type, handler] of Object.entries(handlers)) on.addEventListener(type, handler, { ...how, signal: ac.signal })
  return () => ac.abort()
}
/** follow a pressed pointer until it is let go */
export function drag(on: EventTarget, move: (e: PointerEvent) => void, up: () => void) {
  const end = () => { stop(); up() }, stop = listen(on, { pointermove: move, pointerup: end, pointercancel: end })
}
/** an open / closed state that is remembered under `key` */
export function useOpen(key: string, first = true) {
  const [open, setOpen] = useState(() => { const v = localStorage.getItem(key); return v === null ? first : v === '1' })
  return [open, () => { localStorage.setItem(key, open ? '0' : '1'); setOpen(!open) }] as const
}

export function Button({ variant = 'default', size = 'md', icon, className, children, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'default' | 'primary' | 'ghost' | 'danger'; size?: 'sm' | 'md'; icon?: ReactNode }) {
  return <button type="button" {...p} className={cx('btn', `btn-${variant}`, `btn-${size}`, className)}>{icon}{children}</button>
}
/** label is required: used for the tooltip and screen readers. Put the shortcut in `keys`. */
export function IconButton({ label, keys, active, className, children, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; keys?: string; active?: boolean }) {
  return <button type="button" aria-label={label} title={keys ? `${label}  (${keys})` : label} aria-pressed={active} {...p} className={cx('ibtn', active && 'on', className)}>{children}</button>
}

export interface SliderProps {
  label: string; value: number; min: number; max: number; step?: number; defaultValue?: number
  /** every tick while dragging */
  onChange(v: number): void
  /** once at the end of an interaction */
  onCommit?(v: number): void
  format?(v: number): string
  /** css gradient for the track (temp, tint, hue...) */
  track?: string
  disabled?: boolean; title?: string
}
/** Lightroom-style row: label, value (click to type), track with centre-origin fill. Double-click label/track resets. Arrow keys step, Shift = x10. */
export function Slider({ label, value, min, max, step = 1, defaultValue = 0, onChange, onCommit, format, track, disabled, title }: SliderProps) {
  const ref = useRef<HTMLDivElement>(null)
  const last = useRef(value); last.current = value
  const clamp = (v: number) => Math.min(max, Math.max(min, v))
  const dec = step < 1 ? Math.max(0, Math.ceil(-Math.log10(step))) : 0
  const snap = (v: number) => Number(clamp(Math.round(v / step) * step).toFixed(dec))
  const f = (v: number) => (v - min) / (max - min)
  const fmt = format ?? ((v: number) => (min < 0 && v > 0 ? '+' : '') + v.toFixed(dec))
  const put = (v: number, commit: boolean) => { const s = snap(v); if (s !== last.current) { last.current = s; onChange(s) } if (commit) onCommit?.(s) }
  const down = (e: React.PointerEvent) => {
    if (disabled || e.button !== 0) return
    const el = ref.current!, r = el.getBoundingClientRect()
    el.focus({ preventScroll: true }); el.setPointerCapture(e.pointerId)
    // grabbing the thumb keeps its offset; clicking the track jumps
    const thumbX = r.left + f(last.current) * r.width
    let x = e.clientX, v = Math.abs(x - thumbX) < 9 ? last.current : min + ((x - r.left) / r.width) * (max - min)
    put(v, false)
    drag(el, (ev) => { v = clamp(v + ((ev.clientX - x) / r.width) * (max - min) * (ev.shiftKey ? 0.2 : 1)); x = ev.clientX; put(v, false) }, () => onCommit?.(last.current))
  }
  const key = (e: React.KeyboardEvent) => {
    const d = arrowDir(e)
    if (d) { e.preventDefault(); e.stopPropagation(); put(last.current + d * step * (e.shiftKey ? 10 : 1), true) }
    else if (e.key === 'Home') put(min, true); else if (e.key === 'End') put(max, true)
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.stopPropagation(); put(defaultValue, true) }
  }
  const a = f(clamp(defaultValue)), b = f(clamp(value))
  return (
    <SliderRow ref={ref} label={label} text={fmt(value)} at={b} mod={value !== defaultValue} rail={track} disabled={disabled} title={title} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
      onType={(v) => put(v, true)} onReset={() => put(defaultValue, true)} onPointerDown={down} onKeyDown={key}>
      {!track && <div className="sl-fill" style={{ left: `${Math.min(a, b) * 100}%`, width: `${Math.abs(b - a) * 100}%` }} />}
    </SliderRow>
  )
}
/** which way an arrow key moves a value: 1, -1, or 0 for any other key */
export const arrowDir = (e: { key: string }) => ({ ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 })[e.key] ?? 0
/** What every slider looks like: label, value (click to type), track with its thumb at `at` (0..1). A double click on the label or track resets. */
export function SliderRow({ label, text, spoken = text, at, mod, rail, disabled, title, onType, onReset, children, ...track }: { label: string; text: string; spoken?: string; at: number; mod: boolean; rail?: string; disabled?: boolean; onType(v: number): void; onReset(): void } & React.ComponentProps<'div'>) {
  const [typing, setTyping] = useState<string | null>(null)
  return (
    <div className={cx('sl', disabled && 'off', mod && 'mod')} title={title}>
      <span className="sl-label" onDoubleClick={onReset}>{label}</span>
      {typing === null
        ? <button type="button" className="sl-val num" tabIndex={-1} onClick={() => !disabled && setTyping(String(track['aria-valuenow']))}>{text}</button>
        : <input className="sl-val num" autoFocus value={typing} onFocus={(e) => e.target.select()} onChange={(e) => setTyping(e.target.value)}
            onBlur={() => { const v = parseFloat(typing); if (!Number.isNaN(v)) onType(v); setTyping(null) }}
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setTyping(null) }} />}
      <div className="sl-track" role="slider" tabIndex={disabled ? -1 : 0} aria-label={label} {...track} aria-valuetext={spoken} onDoubleClick={onReset}>
        <div className="sl-rail" style={rail ? { background: rail, height: 4 } : undefined} />
        {children}
        <div className="sl-thumb" style={{ left: `${at * 100}%` }} />
      </div>
    </div>
  )
}

export function Toggle({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange(v: boolean): void; disabled?: boolean }) {
  return <label className={cx('tg', disabled && 'off')}><span>{label}</span><input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><i /></label>
}
export function Checkbox({ label, checked, onChange, disabled }: { label: ReactNode; checked: boolean; onChange(v: boolean): void; disabled?: boolean }) {
  return <label className={cx('cb', disabled && 'off')}><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><i>{checked && <Check size={11} strokeWidth={3.5} />}</i><span>{label}</span></label>
}
type Option<T, L> = { value: T; label: L; title?: string }
/** a list, or simply { value: label } */
type Options<T extends string, L> = Option<T, L>[] | Record<T, L>
const list = <T extends string, L>(o: Options<T, L>) => (Array.isArray(o) ? o : Object.entries<L>(o).map(([value, label]) => ({ value, label }))) as Option<T, L>[]
export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: Options<T, ReactNode>; onChange(v: T): void; label: string }) {
  return <div className="seg" role="radiogroup" aria-label={label}>{list(options).map((o) => <button type="button" key={o.value} role="radio" aria-checked={o.value === value} title={o.title} className={o.value === value ? 'on' : ''} onClick={() => onChange(o.value)}>{o.label}</button>)}</div>
}
export function Select<T extends string>({ value, options, onChange, label }: { value: T; options: Options<T, string>; onChange(v: T): void; label: string }) {
  return <select className="sel" aria-label={label} value={value} onChange={(e) => onChange(e.target.value as T)}>{list(options).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
}
/** Enter, or leaving the field, commits; in a multiline field it is Ctrl or Cmd with Enter. */
export function TextField({ label, hideLabel, multiline, value, onChange, onCommit, onEscape, placeholder, autoFocus }: { label: string; hideLabel?: boolean; multiline?: boolean; value: string; onChange(v: string): void; onCommit?(): void; /** put the old text back; the field is then left */ onEscape?(): void; placeholder?: string; autoFocus?: boolean }) {
  const key = (e: React.KeyboardEvent<HTMLElement>) => {
    const field = e.currentTarget
    e.stopPropagation()
    if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) field.blur()
    if (e.key === 'Escape' && onEscape) { onEscape(); setTimeout(() => field.blur()) }
  }
  const p = { value, placeholder, autoFocus, 'aria-label': label, onChange: (e: { target: { value: string } }) => onChange(e.target.value), onBlur: onCommit, onKeyDown: key }
  return <label className="tf">{!hideLabel && <span>{label}</span>}{multiline ? <textarea rows={2} {...p} /> : <input type="text" {...p} />}</label>
}

/** One line of a form: what it is on the left, the control on the right. `grow` stacks tall contents. */
export const Field = ({ label, grow, children }: { label: string; grow?: boolean; children: ReactNode }) => <div className="ef"><span>{label}</span><div className={grow ? 'grow' : undefined}>{children}</div></div>
/** a chosen folder with a button to choose another; `children` when it is shown as something else than its path */
export const FolderRow = ({ path, onChange, children = path }: { path: string; onChange(): void; children?: ReactNode }) => <div className="dest"><span title={path}>{children}</span><Button size="sm" onClick={onChange}>Change</Button></div>

/** A name to type and a button that takes it. Enter takes it too, from anywhere in the form; Escape gives up when there is a Cancel. */
export function NameForm({ label, action, value, onChange, onSave, onCancel }: { label: string; action: string; value: string; onChange(v: string): void; onSave(): void; onCancel?(): void }) {
  const save = (e: React.SyntheticEvent) => { e.preventDefault(); onSave() }
  return <form className="name-form" onSubmit={save} onKeyDownCapture={(e) => { if (e.key === 'Enter') { e.stopPropagation(); save(e) } else if (e.key === 'Escape' && onCancel) { e.stopPropagation(); onCancel() } }}>
    <TextField label={label} hideLabel autoFocus placeholder={label} value={value} onChange={onChange} /><Button size="sm" type="submit" disabled={!value.trim()}>{action}</Button>
    {onCancel && <IconButton label="Cancel" onClick={onCancel}><X size={14} /></IconButton>}</form>
}
/** Collapsible panel section. Open state persists by id. `modified` shows a dot; onReset appears on hover. */
export function Section({ id, title, children, defaultOpen = true, modified, onReset, actions }: { id: string; title: string; children: ReactNode; defaultOpen?: boolean; modified?: boolean; onReset?(): void; actions?: ReactNode }) {
  const [open, toggle] = useOpen('ephoto.sec.' + id, defaultOpen)
  return (
    <section className={cx('sec', open && 'open')}>
      <header><button type="button" className="sec-h" aria-expanded={open} onClick={toggle}><ChevronRight size={13} />{title}{modified && <em aria-label="modified" />}</button>
        {modified && onReset && <button type="button" className="sec-reset" onClick={onReset}>Reset</button>}{actions}</header>
      {open && <div className="sec-b">{children}</div>}
    </section>
  )
}

/** `action` is the main button (or buttons), shown after a Cancel that closes; `note` stands before both. `footer` replaces all three. */
export function Dialog({ title, onClose, children, footer, action, cancel = 'Cancel', note, width = 520 }: { title: string; onClose(): void; children: ReactNode; footer?: ReactNode; action?: ReactNode; cancel?: string; note?: ReactNode; width?: number }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); return () => d.close() }, [])
  return createPortal(
    <dialog ref={ref} className="dlg" style={{ width }} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose() }} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation() }}
      onPointerDown={(e) => { if (e.target === ref.current) onClose() }}>
      <div className="dlg-in"><header><h2>{title}</h2><IconButton label="Close" onClick={onClose}><X size={16} /></IconButton></header>
        <div className="dlg-b">{children}</div>
        {(footer || action) && <footer>{footer ?? <>{note}<Button variant="ghost" onClick={onClose}>{cancel}</Button>{action}</>}</footer>}</div>
    </dialog>, document.body)
}

export type MenuItem = { label: string; keys?: string; onSelect?(): void; disabled?: boolean; danger?: boolean; checked?: boolean; children?: MenuItem[] } | 'sep'
/** Positioned menu. Use useMenu() for context menus and dropdowns. */
export function Menu({ items, x, y, onClose, onBack }: { items: MenuItem[]; x: number; y: number; onClose(): void; onBack?(): void }) {
  const ref = useRef<HTMLDivElement>(null), from = useRef(document.activeElement as HTMLElement | null)
  const [pos, setPos] = useState<CSSProperties>({ left: x, top: y, opacity: 0 })
  const [sub, setSub] = useState<{ i: number; x: number; y: number } | null>(null)
  useLayoutEffect(() => { const r = ref.current!.getBoundingClientRect(); setPos({ left: Math.max(4, Math.min(x, innerWidth - r.width - 6)), top: Math.max(4, Math.min(y, innerHeight - r.height - 6)) }); (ref.current!.querySelector('button:not(:disabled)') as HTMLElement)?.focus() }, [x, y])
  useEffect(() => {
    const out = (e: Event) => { if (!(e.target as Element).closest?.('.menu')) onClose() }
    const stop = [listen(window, { pointerdown: out }, { capture: true }), listen(window, { blur: onClose })]
    return () => stop.forEach((end) => end())
  }, [onClose])
  const openSub = (i: number) => { const r = ref.current!.children[i].getBoundingClientRect(); setSub({ i, x: r.right - 2, y: r.top - 5 }) }
  const key = (e: React.KeyboardEvent) => {
    e.stopPropagation()
    const at = [...ref.current!.children].indexOf(document.activeElement!), it = items[at]
    const bs = [...ref.current!.querySelectorAll<HTMLButtonElement>(':scope > button:not(:disabled)')], i = bs.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') bs[(i + 1) % bs.length]?.focus(); else if (e.key === 'ArrowUp') bs[(i - 1 + bs.length) % bs.length]?.focus()
    else if (e.key === 'ArrowRight' && it && it !== 'sep' && it.children) openSub(at)
    else if ((e.key === 'ArrowLeft' || e.key === 'Escape') && onBack) onBack()
    else if (e.key === 'Escape') { onClose(); from.current?.focus() } else return
    e.preventDefault()
  }
  return createPortal(<>
    {/* React sends a press here on to whatever opened the menu, and the grid would take it for a click on empty space */}
    <div ref={ref} className="menu" role="menu" style={pos} onKeyDown={key} onPointerDown={(e) => e.stopPropagation()}>
      {items.map((it, i) => it === 'sep' ? <hr key={i} /> :
        <button type="button" key={i} role="menuitem" disabled={it.disabled} className={it.danger ? 'danger' : ''}
          onPointerEnter={() => (it.children ? openSub(i) : setSub(null))}
          onClick={() => { if (it.children) openSub(i); else { onClose(); it.onSelect?.() } }}>
          <span className="menu-c">{it.checked && <Check size={13} />}</span><span>{it.label}</span><kbd>{it.children ? '›' : it.keys}</kbd></button>)}
    </div>
    {sub && <Menu items={(items[sub.i] as any).children} x={sub.x} y={sub.y} onClose={onClose} onBack={() => { setSub(null); (ref.current!.children[sub.i] as HTMLElement).focus() }} />}
  </>, document.body)
}
export function useMenu() {
  const [m, setM] = useState<{ items: MenuItem[]; x: number; y: number } | null>(null)
  const close = useCallback(() => setM(null), [])
  return {
    /** from a contextmenu/click event; buttons open below themselves */
    open: (e: React.MouseEvent, items: MenuItem[]) => { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); setM(e.type === 'contextmenu' ? { items, x: e.clientX, y: e.clientY } : { items, x: r.left, y: r.bottom + 4 }) },
    node: m && <Menu {...m} onClose={close} />,
  }
}
export function Progress({ value, label }: { value: number | null; label?: string }) {
  return <div className={cx('prog', value === null && 'ind')} role="progressbar" aria-label={label} aria-valuenow={value === null ? undefined : Math.round(value * 100)}><i style={value === null ? undefined : { transform: `scaleX(${value})` }} /></div>
}
export function Toasts() {
  const items = useToasts((s) => s.items)
  return <div className="toasts" role="status" aria-live="polite">{items.map((t) => <div key={t.id} className={`toast ${t.kind}`}><div><b>{t.title}</b>{t.detail && <p>{t.detail}</p>}</div>
    {t.action && <Button size="sm" onClick={() => { t.action!.run(); toast.dismiss(t.id) }}>{t.action.label}</Button>}<IconButton label="Dismiss" onClick={() => toast.dismiss(t.id)}><X size={14} /></IconButton></div>)}</div>
}
