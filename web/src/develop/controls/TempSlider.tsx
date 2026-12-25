import { useRef } from 'react'
import { arrowDir, drag, SliderRow } from '../../ui/kit'
import { clamp, localPart } from '../geometry'

const LO = 2000, HI = 50000
// equal steps on the slider are equal visual steps: mired scale, with the cool end compressed
const u = (k: number) => (1e6 / LO - 1e6 / k) / (1e6 / LO - 1e6 / HI)
const inv = (t: number) => 1e6 / (1e6 / LO - t * (1e6 / LO - 1e6 / HI))
const snap = (k: number) => { const s = k < 5000 ? 10 : k < 10000 ? 50 : 500; return clamp(Math.round(k / s) * s, LO, HI) }

/** White balance temperature. Same look and keys as the kit Slider, on a mired scale. */
export function TempSlider({ value, def, onChange, onCommit }: { value: number; def: number; onChange(v: number): void; onCommit(v: number): void }) {
  const ref = useRef<HTMLDivElement>(null)
  const last = useRef(value); last.current = value
  const put = (k: number, commit: boolean) => { const v = clamp(Math.round(k), LO, HI); if (v !== last.current) { last.current = v; onChange(v) } if (commit) onCommit(v) }
  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const el = ref.current!, { width } = el.getBoundingClientRect()
    el.focus({ preventScroll: true }); el.setPointerCapture(e.pointerId)
    // a press away from the thumb brings it there first
    let x = e.clientX, t = localPart(el, e)[0]
    if (Math.abs(t - u(last.current)) * width < 9) t = u(last.current); else put(snap(inv(t)), false)
    drag(el, (ev) => { t = clamp(t + ((ev.clientX - x) / width) * (ev.shiftKey ? 0.2 : 1), 0, 1); x = ev.clientX; put(snap(inv(t)), false) }, () => onCommit(last.current))
  }
  const key = (e: React.KeyboardEvent) => {
    const d = arrowDir(e)
    if (d) { e.preventDefault(); e.stopPropagation(); put(last.current + d * (e.shiftKey ? 500 : 50), true) }
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.stopPropagation(); put(def, true) }
  }
  const shown = Math.round(value)
  return <SliderRow ref={ref} label="Temperature" text={`${shown} K`} spoken={`${shown} kelvin`} at={u(clamp(value, LO, HI))} mod={Math.abs(value - def) > 1} rail="linear-gradient(90deg,#4a7fc4,#8a8f96 52%,#d9a441)"
    aria-valuemin={LO} aria-valuemax={HI} aria-valuenow={shown} onType={(v) => put(v, true)} onReset={() => put(def, true)} onPointerDown={down} onKeyDown={key} />
}
