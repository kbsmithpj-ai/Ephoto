import { useEffect, useRef } from 'react'
import type { GradeWheel } from '../../types/edits'
import { clamp } from '../geometry'
import { useDrag } from '../params'

/** Hue/saturation wheel. Drag the dot; Shift keeps the hue, Cmd/Ctrl moves slowly, double-click resets. */
export function Wheel({ label, value, size, onChange, onCommit }: { label: string; value: GradeWheel; size: number; onChange(v: Pick<GradeWheel, 'hue' | 'sat'>): void; onCommit(): void }) {
  const cv = useRef<HTMLCanvasElement>(null)
  const R = size / 2
  useEffect(() => {
    const c = cv.current!, k = devicePixelRatio, n = Math.round(size * k); c.width = c.height = n
    const g = c.getContext('2d')!, im = g.createImageData(n, n), m = n / 2
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const dx = x + 0.5 - m, dy = y + 0.5 - m, d = Math.hypot(dx, dy) / m
      if (d > 1) continue
      const h = ((Math.atan2(-dy, dx) * 180) / Math.PI + 360) % 360, s = d * 0.62, i = (y * n + x) * 4, L = 0.42
      const f = (o: number) => { const t = (o + h / 30) % 12; return L - s * Math.min(L, 1 - L) * Math.max(-1, Math.min(t - 3, 9 - t, 1)) }
      im.data[i] = f(0) * 255; im.data[i + 1] = f(8) * 255; im.data[i + 2] = f(4) * 255; im.data[i + 3] = 255 * clamp((1 - d) * m, 0, 1)
    }
    g.putImageData(im, 0, 0)
  }, [size])
  const a = (value.hue * Math.PI) / 180, px = R + Math.cos(a) * (value.sat / 100) * R, py = R - Math.sin(a) * (value.sat / 100) * R
  const down = useDrag((e) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    let x = px, y = py
    const near = Math.hypot(e.clientX - r.left - px, e.clientY - r.top - py) < 10
    const emit = (keepHue: boolean) => {
      const dx = x - R, dy = R - y
      let hue = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360, sat = clamp((Math.hypot(dx, dy) / R) * 100, 0, 100)
      if (keepHue) { const c = Math.cos(a), s = Math.sin(a); hue = value.hue; sat = clamp(((dx * c + dy * s) / R) * 100, 0, 100) }
      onChange({ hue: Math.round(hue), sat: Math.round(sat) })
    }
    if (!near) { x = e.clientX - r.left; y = e.clientY - r.top; emit(e.shiftKey) }
    let lx = e.clientX, ly = e.clientY
    return {
      move(ev) { const k = ev.metaKey || ev.ctrlKey ? 0.2 : 1; x += (ev.clientX - lx) * k; y += (ev.clientY - ly) * k; lx = ev.clientX; ly = ev.clientY; emit(ev.shiftKey) },
      up: onCommit,
    }
  })
  return (
    <div className="dv-wheel" style={{ width: size, height: size }} role="group" aria-label={`${label} color wheel, hue ${Math.round(value.hue)}, saturation ${Math.round(value.sat)}`} title="Drag to tint. Shift keeps the hue, double-click resets."
      onPointerDown={down} onDoubleClick={() => { onChange({ hue: 0, sat: 0 }); onCommit() }}>
      <canvas ref={cv} style={{ width: size, height: size }} />
      <i style={{ left: px, top: py, background: value.sat ? `hsl(${value.hue} ${30 + value.sat * 0.6}% 55%)` : undefined }} />
    </div>
  )
}
