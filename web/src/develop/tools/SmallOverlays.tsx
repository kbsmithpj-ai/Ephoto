/** Single-purpose layers over the photo: white balance picker, targeted adjustment, before / after split. */
import { useEffect, useRef, useState } from 'react'
import { bandsOf, wbFromPixel } from '../../engine'
import { useDevelop } from '../../state/develop'
import type { EditParams, HslChannel } from '../../types/edits'
import { HSL_CHANNELS } from '../../types/edits'
import { toast } from '../../ui/toast'
import { dev, patch, setTool, ui } from '../actions'
import { PARAM_REGIONS } from '../curveMath'
import { clamp } from '../geometry'
import { signed, useDrag } from '../params'
import { currentView, onReadout, outSize, readAt, session, shown, type Readout } from '../view'
import { useUi } from '../ui'
import { localPt } from './HealOverlay'

export function WbOverlay() {
  const ref = useRef<HTMLDivElement>(null), [r, setR] = useState<Readout | null>(null)
  useEffect(() => onReadout(setR), [])
  const click = (e: React.PointerEvent) => {
    if (e.button) return
    const p = localPt(ref.current!, e), k = ui().stage.dpr, info = dev().info
    // average a small patch so one noisy pixel can't decide
    const px = [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]].map(([dx, dy]) => session?.pick(p[0] * k + dx, p[1] * k + dy)?.linear).filter(Boolean) as number[][]
    if (!info || !px.length) return
    const wb = wbFromPixel(info, [0, 1, 2].map((c) => px.reduce((s, q) => s + q[c], 0) / px.length))
    if (!wb) return void toast.show('That spot is too dark to read', 'Pick something gray or white that isn’t blown out.')
    dev().update({ wb: { mode: 'custom', temp: Math.round(clamp(wb.temp, 2000, 50000)), tint: Math.round(wb.tint) } }, 'White balance from photo')
    setTool('wbPicker')
  }
  return (
    <div ref={ref} className="dv-ov pick" onPointerDown={click} onPointerLeave={() => setR(null)}>
      {r && <div className="dv-loupe" style={{ left: r.x + 18, top: r.y + 18 }}><i style={{ background: `rgb(${r.rgb.join(' ')})` }} /><span className="num">{r.rgb.map((v) => Math.round((v / 255) * 100)).join('  ')}</span></div>}
      <div className="dv-pill">Click something that should be neutral gray or white. Esc cancels.</div>
    </div>
  )
}

const top = (w: Record<HslChannel, number>) => HSL_CHANNELS.reduce((a, b) => (w[b] > w[a] ? b : a))
export function TargetedOverlay() {
  const kind = useUi((s) => s.targeted?.kind), ref = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<{ x: number; y: number; t: string } | null>(null)
  useEffect(() => { const off = onReadout((r) => { if (kind !== 'curve') ui().set({ hoverChannel: r ? top(bandsOf(r.linear)) : null }) }); return () => { off(); ui().set({ hoverChannel: null }) } }, [kind])
  const down = useDrag((e) => {
    const p = localPt(ref.current!, e), k = ui().stage.dpr, s = session?.pick(p[0] * k, p[1] * k)
    if (!s || !kind) return
    if (kind === 'curve') {
      const l = (0.2126 * s.rgb[0] + 0.7152 * s.rgb[1] + 0.0722 * s.rgb[2]) / 255, regions = Object.keys(PARAM_REGIONS) as (keyof typeof PARAM_REGIONS)[]
      const reg = regions.find((r) => l <= PARAM_REGIONS[r][1]) ?? 'highlights', v0 = dev().edit.curve.parametric[reg]
      return { move: (ev, _dx, dy) => { const v = Math.round(clamp(v0 - dy * 0.5 * (ev.shiftKey ? 0.25 : 1), -100, 100)); patch(`curve.parametric.${reg}`, v, reg, false); setTip({ x: p[0], y: p[1], t: `${reg} ${signed(v)}` }) }, up: () => { setTip(null); dev().commit(`Curve ${reg}`) } }
    }
    const w = bandsOf(s.linear), start = dev().edit, table = (d: EditParams) => (kind === 'bw' ? d.bw.mix : d.hsl[kind])
    const on = HSL_CHANNELS.filter((c) => w[c] > 0.08), main = top(w)
    return {
      move(ev, _dx, dy) {
        const d = -dy * 0.5 * (ev.shiftKey ? 0.25 : 1), next = { ...table(start) }
        for (const c of on) next[c] = Math.round(clamp(table(start)[c] + d * (w[c] / w[main]), -100, 100))
        patch(kind === 'bw' ? 'bw.mix' : `hsl.${kind}`, next, 'Color mixer', false)
        setTip({ x: p[0], y: p[1], t: on.map((c) => `${c} ${signed(next[c])}`).join('   ') })
      },
      up() { setTip(null); dev().commit(kind === 'bw' ? 'Black & white mix' : `${{ hue: 'Hue', sat: 'Saturation', lum: 'Luminance' }[kind]} of ${on.join(' and ')}`) },
    }
  })
  return <div ref={ref} className="dv-ov target" onPointerDown={down} onPointerMove={(e) => { const p = localPt(ref.current!, e); if (!e.buttons) readAt(p[0], p[1]) }}>{tip && <div className="dv-loupe" style={{ left: tip.x + 16, top: tip.y - 14 }}><span className="num">{tip.t}</span></div>}</div>
}

/** Draggable divider for the before | after view. */
export function SplitOverlay() {
  const x = useDevelop((s) => s.compareSplit) ?? 0.5, stage = useUi((s) => s.stage)
  useUi((s) => s.view); useDevelop((s) => s.edit.crop)
  const v = currentView(), out = outSize(shown()), k = stage.dpr
  const l = Math.max(0, (v.width / 2 - v.cx * out.w * v.zoom) / k), r = Math.min(stage.w, l + (out.w * v.zoom) / k)
  const down = useDrag(() => { const s = dev().compareSplit ?? 0.5; return { move: (_e, dx) => dev().set({ compareSplit: clamp(s + dx / stage.w, l / stage.w, r / stage.w) }) } })
  return <div className="dv-split" style={{ left: `${x * 100}%` }} role="separator" aria-label="Before and after divider" onPointerDown={down}><span className="a">Before</span><i /><span className="b">After</span></div>
}
