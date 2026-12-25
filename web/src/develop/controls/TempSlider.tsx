import { useRef, useState } from 'react'
import { clamp } from '../geometry'

const LO = 2000, HI = 50000
// equal steps on the slider are equal visual steps: mired scale, with the cool end compressed
const u = (k: number) => (1e6 / LO - 1e6 / k) / (1e6 / LO - 1e6 / HI)
const inv = (t: number) => 1e6 / (1e6 / LO - t * (1e6 / LO - 1e6 / HI))
const snap = (k: number) => { const s = k < 5000 ? 10 : k < 10000 ? 50 : 500; return clamp(Math.round(k / s) * s, LO, HI) }

/** White balance temperature. Same look and keys as the kit Slider, on a mired scale. */
export function TempSlider({ value, def, onChange, onCommit }: { value: number; def: number; onChange(v: number): void; onCommit(v: number): void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [typing, setTyping] = useState<string | null>(null)
  const last = useRef(value); last.current = value
  const put = (k: number, commit: boolean) => { const v = clamp(Math.round(k), LO, HI); if (v !== last.current) { last.current = v; onChange(v) } if (commit) onCommit(v) }
  const mod = Math.abs(value - def) > 1
  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const el = ref.current!, r = el.getBoundingClientRect()
    el.focus({ preventScroll: true }); el.setPointerCapture(e.pointerId)
    let t = Math.abs(e.clientX - (r.left + u(last.current) * r.width)) < 9 ? u(last.current) : (put(snap(inv((e.clientX - r.left) / r.width)), false), (e.clientX - r.left) / r.width), x = e.clientX
    const move = (ev: PointerEvent) => { t = clamp(t + ((ev.clientX - x) / r.width) * (ev.shiftKey ? 0.2 : 1), 0, 1); x = ev.clientX; put(snap(inv(t)), false) }
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); onCommit(last.current) }
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up)
  }
  const key = (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0
    if (d) { e.preventDefault(); e.stopPropagation(); put(last.current + d * (e.shiftKey ? 500 : 50), true) }
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.stopPropagation(); put(def, true) }
  }
  return (
    <div className={mod ? 'sl mod' : 'sl'}>
      <span className="sl-label" onDoubleClick={() => put(def, true)}>Temperature</span>
      {typing === null
        ? <button type="button" className="sl-val num" tabIndex={-1} onClick={() => setTyping(String(Math.round(value)))}>{Math.round(value)} K</button>
        : <input className="sl-val num" autoFocus value={typing} onFocus={(e) => e.target.select()} onChange={(e) => setTyping(e.target.value)}
            onBlur={() => { const v = parseFloat(typing); if (!Number.isNaN(v)) put(v, true); setTyping(null) }}
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setTyping(null) }} />}
      <div ref={ref} className="sl-track" role="slider" tabIndex={0} aria-label="Temperature" aria-valuemin={LO} aria-valuemax={HI} aria-valuenow={Math.round(value)} aria-valuetext={`${Math.round(value)} kelvin`}
        onPointerDown={down} onKeyDown={key} onDoubleClick={() => put(def, true)}>
        <div className="sl-rail" style={{ background: 'linear-gradient(90deg,#4a7fc4,#8a8f96 52%,#d9a441)', height: 4 }} />
        <div className="sl-thumb" style={{ left: `${u(clamp(value, LO, HI)) * 100}%` }} />
      </div>
    </div>
  )
}
