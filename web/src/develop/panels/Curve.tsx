import { useEffect, useMemo, useRef, useState } from 'react'
import { MousePointerClick } from 'lucide-react'
import { useDevelop } from '../../state/develop'
import type { CurvePoints } from '../../types/edits'
import { linearCurve } from '../../types/edits'
import { IconButton, Segmented, Select } from '../../ui/kit'
import { dev, live, patch, same, ui } from '../actions'
import { evalCurve, PARAM_REGIONS, parametricCurve } from '../curveMath'
import { clamp } from '../geometry'
import { onHistogram, onReadout } from '../view'
import { EditSection, Param, useDrag } from '../params'
import { useUi } from '../ui'

type Tab = 'param' | 'rgb' | 'r' | 'g' | 'b'
const H = 200
const COLOR: Record<Exclude<Tab, 'param'>, string> = { rgb: '#e8e8e8', r: '#e8675c', g: '#6cc070', b: '#6a9cf0' }
const NAME: Record<Exclude<Tab, 'param'>, string> = { rgb: 'Tone curve', r: 'Red curve', g: 'Green curve', b: 'Blue curve' }
const SHAPES: Record<string, CurvePoints> = {
  linear: linearCurve(), medium: [[0, 0], [0.25, 0.215], [0.5, 0.5], [0.75, 0.785], [1, 1]], strong: [[0, 0], [0.25, 0.18], [0.5, 0.5], [0.75, 0.825], [1, 1]],
  matte: [[0, 0.07], [0.25, 0.235], [0.75, 0.77], [1, 0.97]], negative: [[0, 1], [1, 0]],
}
type Region = keyof typeof PARAM_REGIONS

export function Curve() {
  const [tab, setTab] = useState<Tab>('rgb')
  const curve = useDevelop((s) => s.edit.curve)
  const targeted = useUi((s) => s.targeted?.kind === 'curve')
  const mod = (k: Tab) => (k === 'param' ? Object.values(curve.parametric).some(Boolean) : !same(curve[k], linearCurve()))
  const dot = (k: Tab, l: string) => ({ value: k, label: <>{l}{mod(k) && <b className="dv-dot" />}</>, title: k === 'param' ? 'Shape the curve with four sliders' : NAME[k] })
  const shape = tab === 'param' ? 'custom' : Object.keys(SHAPES).find((k) => same(SHAPES[k], curve[tab])) ?? 'custom'
  return (
    <EditSection id="curve" title="Tone curve" keys={['curve']}>
      <div className="dv-row">
        <Segmented<Tab> label="Curve" value={tab} onChange={setTab} options={[dot('param', 'Regions'), dot('rgb', 'RGB'), dot('r', 'R'), dot('g', 'G'), dot('b', 'B')]} />
        <IconButton label="Drag on the photo to change the tone under the pointer" active={targeted} onClick={() => ui().set({ targeted: targeted ? null : { kind: 'curve' } })}><MousePointerClick size={15} /></IconButton>
      </div>
      {targeted && <p className="dv-hint">Drag up or down on the photo to lighten or darken that tone.</p>}
      {tab === 'param' ? <Parametric /> : <>
        <Points key={tab} ch={tab} />
        <div className="dv-row"><span className="dv-lab">Shape</span>
          <Select label="Curve shape" value={shape} onChange={(v) => v !== 'custom' && patch(`curve.${tab}`, SHAPES[v], `${NAME[tab]}: ${v}`, true)}
            options={[{ value: 'linear', label: 'Linear' }, { value: 'medium', label: 'Medium contrast' }, { value: 'strong', label: 'Strong contrast' }, { value: 'matte', label: 'Matte' }, { value: 'negative', label: 'Negative' }, ...(shape === 'custom' ? [{ value: 'custom', label: 'Custom' }] : [])]} /></div>
        <p className="dv-hint">Click the curve to add a point. Double-click a point to remove it.</p>
      </>}
    </EditSection>
  )
}

/** Shared plot: histogram, grid, curve path, live marker for the tone under the pointer. */
function Plot({ y, color, children, onDown, onMove, onLeave, svgRef, band }: { y(x: number): number; color: string; children?: React.ReactNode; onDown?(e: React.PointerEvent): void; onMove?(e: React.PointerEvent): void; onLeave?(): void; svgRef: React.RefObject<SVGSVGElement | null>; band?: [number, number] | null }) {
  const cv = useRef<HTMLCanvasElement>(null), mark = useRef<SVGGElement>(null)
  useEffect(() => onHistogram((h) => {
    const c = cv.current; if (!c) return
    const g = c.getContext('2d')!; c.width = 256; c.height = 100; g.fillStyle = '#ffffff17'
    let m = 1; for (let i = 2; i < 254; i++) m = Math.max(m, h.l[i])
    for (let i = 0; i < 256; i++) { const v = Math.min(1, Math.sqrt(h.l[i] / m)) * 100; g.fillRect(i, 100 - v, 1, v) }
  }), [])
  const yr = useRef(y); yr.current = y
  useEffect(() => onReadout((r) => {
    const el = mark.current; if (!el) return
    el.style.display = r ? '' : 'none'
    if (r) { const x = (0.2126 * r.rgb[0] + 0.7152 * r.rgb[1] + 0.0722 * r.rgb[2]) / 255; el.setAttribute('transform', `translate(${x * 100} ${100 - x * 100})`) }
  }), [])
  const d = useMemo(() => { let s = ''; for (let i = 0; i <= 100; i++) s += `${i ? 'L' : 'M'}${i} ${(100 - clamp(y(i / 100), 0, 1) * 100).toFixed(2)}`; return s }, [y])
  return (
    <div className="dv-curve" style={{ height: H }}>
      <canvas ref={cv} />
      <svg ref={svgRef} viewBox="0 0 100 100" preserveAspectRatio="none" onPointerDown={onDown} onPointerMove={onMove} onPointerLeave={onLeave}>
        {band && <rect x={band[0] * 100} width={(band[1] - band[0]) * 100} y={0} height={100} fill="#fff" opacity={0.07} />}
        <path d="M25 0V100M50 0V100M75 0V100M0 25H100M0 50H100M0 75H100" stroke="#fff" opacity=".08" vectorEffect="non-scaling-stroke" fill="none" />
        <path d="M0 100L100 0" stroke="#fff" opacity=".16" vectorEffect="non-scaling-stroke" />
        <path d={d} stroke={color} strokeWidth={1.6} fill="none" vectorEffect="non-scaling-stroke" />
        <g ref={mark} style={{ display: 'none' }}><path d="M0 -200V200" stroke="var(--accent)" vectorEffect="non-scaling-stroke" opacity=".8" /></g>
      </svg>
      {children}
    </div>
  )
}

function Points({ ch }: { ch: Exclude<Tab, 'param'> }) {
  const pts = useDevelop((s) => s.edit.curve[ch])
  const svg = useRef<SVGSVGElement>(null)
  const [sel, setSel] = useState<number | null>(null)
  const [read, setRead] = useState<[number, number] | null>(null)
  const put = (p: CurvePoints) => live((e) => ({ ...e, curve: { ...e.curve, [ch]: p } }))
  const at = (e: { clientX: number; clientY: number }): [number, number] => { const r = svg.current!.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height] }
  const y = useMemo(() => evalCurve(pts), [pts])
  const commit = () => dev().commit(NAME[ch])
  const down = useDrag((e) => {
    const cur = dev().edit.curve[ch]
    const [mx, my] = at(e)
    let i = cur.findIndex((p) => Math.hypot(p[0] - mx, p[1] - my) < 0.05)
    let base = cur
    if (i < 0) {
      if (mx <= 0.01 || mx >= 0.99 || cur.length >= 16) return
      // clicking on the line keeps its height, clicking away from it pulls the line there
      const on = evalCurve(cur)(mx)
      i = cur.findIndex((p) => p[0] > mx); if (i < 0) i = cur.length
      base = [...cur.slice(0, i), [mx, Math.abs(on - my) < 0.06 ? clamp(on, 0, 1) : clamp(my, 0, 1)], ...cur.slice(i)] as CurvePoints
      put(base)
    }
    setSel(i)
    svg.current!.parentElement!.focus()
    const start = base[i], gone = base.filter((_, k) => k !== i)
    return {
      move(ev, dx, dy) {
        const r = svg.current!.getBoundingClientRect(), k = ev.shiftKey ? 0.25 : 1
        const end = i === 0 || i === base.length - 1
        const out = !end && (ev.clientY < r.top - 30 || ev.clientY > r.bottom + 30 || ev.clientX < r.left - 30 || ev.clientX > r.right + 30)
        const lo = i ? base[i - 1][0] + 0.01 : 0, hi = i < base.length - 1 ? base[i + 1][0] - 0.01 : 1
        const p: [number, number] = [clamp(start[0] + (dx * k) / r.width, lo, hi), clamp(start[1] - (dy * k) / r.height, 0, 1)]
        setRead(out ? null : p)
        put(out ? gone : (base.map((q, n) => (n === i ? p : q)) as CurvePoints))
      },
      up() { setRead(null); commit() },
    }
  })
  const remove = (i: number) => { if (i > 0 && i < pts.length - 1) { put(pts.filter((_, k) => k !== i)); commit(); setSel(null) } else { put(pts.map((p, k) => (k === i ? [i ? 1 : 0, i ? 1 : 0] : p)) as CurvePoints); commit() } }
  const key = (e: React.KeyboardEvent) => {
    if (sel === null || !pts[sel]) return
    const s = e.shiftKey ? 0.04 : 0.004
    const d = ({ ArrowUp: [0, s], ArrowDown: [0, -s], ArrowLeft: [-s, 0], ArrowRight: [s, 0] } as Record<string, number[]>)[e.key]
    if (d) {
      const lo = sel ? pts[sel - 1][0] + 0.01 : 0, hi = sel < pts.length - 1 ? pts[sel + 1][0] - 0.01 : 1
      put(pts.map((p, k) => (k === sel ? [clamp(p[0] + d[0], lo, hi), clamp(p[1] + d[1], 0, 1)] : p)) as CurvePoints); commit()
    } else if (e.key === 'Delete' || e.key === 'Backspace') remove(sel)
    else return
    e.preventDefault(); e.stopPropagation()
  }
  const p = read ?? (sel !== null ? pts[sel] : null)
  return (
    <div className="dv-curvebox" tabIndex={0} role="group" aria-label={`${NAME[ch]}, ${pts.length} points. Arrow keys move the selected point.`} onKeyDown={key} onDoubleClick={(e) => { const [mx, my] = at(e); const i = pts.findIndex((q) => Math.hypot(q[0] - mx, q[1] - my) < 0.06); if (i >= 0) remove(i) }}>
      <Plot y={y} color={COLOR[ch]} svgRef={svg} onDown={down}>
        {pts.map((q, i) => <i key={i} className={i === sel ? 'pt on' : 'pt'} style={{ left: `${q[0] * 100}%`, top: `${100 - q[1] * 100}%` }} />)}
        {p && <span className="dv-curveread num">{Math.round(p[0] * 255)} → {Math.round(p[1] * 255)}</span>}
      </Plot>
    </div>
  )
}

function Parametric() {
  const v = useDevelop((s) => s.edit.curve.parametric)
  const svg = useRef<SVGSVGElement>(null)
  const [hot, setHot] = useState<Region | null>(null)
  const y = useMemo(() => parametricCurve(v), [v])
  const at = (e: React.PointerEvent): Region => { const r = svg.current!.getBoundingClientRect(), x = (e.clientX - r.left) / r.width; return (Object.keys(PARAM_REGIONS) as Region[]).find((k) => x <= PARAM_REGIONS[k][1]) ?? 'highlights' }
  const down = useDrag((e) => {
    const k = at(e), s = dev().edit.curve.parametric[k]
    setHot(k)
    return { move: (ev, _dx, dy) => patch(`curve.parametric.${k}`, Math.round(clamp(s - dy * 0.8 * (ev.shiftKey ? 0.25 : 1), -100, 100)), k, false), up: () => dev().commit(`Curve ${k}`) }
  })
  return <>
    <Plot y={y} color="#e8e8e8" svgRef={svg} onDown={down} onMove={(e) => !e.buttons && setHot(at(e))} onLeave={() => setHot(null)} band={hot && (PARAM_REGIONS[hot] as [number, number])} />
    {(['highlights', 'lights', 'darks', 'shadows'] as Region[]).map((k) => <div key={k} onPointerEnter={() => setHot(k)} onPointerLeave={() => setHot(null)}><Param p={`curve.parametric.${k}`} label={k[0].toUpperCase() + k.slice(1)} name={`Curve ${k}`} /></div>)}
  </>
}
