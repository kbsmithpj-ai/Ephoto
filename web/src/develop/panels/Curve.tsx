import { useEffect, useMemo, useRef, useState } from 'react'
import { MousePointerClick } from 'lucide-react'
import { useDevelop } from '../../state/develop'
import { linearCurve, type CurvePoints } from '../../types/edits'
import { cx, IconButton, Segmented, Select } from '../../ui/kit'
import { dev, live, patch, same, ui } from '../actions'
import { evalCurve, luma, PARAM_REGIONS, parametricCurve, regionAt, type Region } from '../curveMath'
import { clamp, localPart, type Pt } from '../geometry'
import { onHistogram, onReadout } from '../view'
import { EditSection, Param, useDrag } from '../params'
import { useUi } from '../ui'

type Channel = 'rgb' | 'r' | 'g' | 'b'
type Tab = Channel | 'param'
const COLOR: Record<Channel, string> = { rgb: '#e8e8e8', r: '#e8675c', g: '#6cc070', b: '#6a9cf0' }
const NAME: Record<Channel, string> = { rgb: 'Tone curve', r: 'Red curve', g: 'Green curve', b: 'Blue curve' }
const SHAPES: Record<string, CurvePoints> = {
  linear: linearCurve(), medium: [[0, 0], [0.25, 0.215], [0.5, 0.5], [0.75, 0.785], [1, 1]], strong: [[0, 0], [0.25, 0.18], [0.5, 0.5], [0.75, 0.825], [1, 1]],
  matte: [[0, 0.07], [0.25, 0.235], [0.75, 0.77], [1, 0.97]], negative: [[0, 1], [1, 0]],
}

export function Curve() {
  const [tab, setTab] = useState<Tab>('rgb')
  const curve = useDevelop((s) => s.edit.curve), photoId = useDevelop((s) => s.photoId)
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
        <Points key={tab + photoId} ch={tab} />
        <div className="dv-row"><span className="dv-lab">Shape</span>
          <Select label="Curve shape" value={shape} onChange={(v) => v !== 'custom' && patch(`curve.${tab}`, SHAPES[v], `${NAME[tab]}: ${v}`, true)}
            options={{ linear: 'Linear', medium: 'Medium contrast', strong: 'Strong contrast', matte: 'Matte', negative: 'Negative', ...(shape === 'custom' && { custom: 'Custom' }) } as Record<string, string>} /></div>
        <p className="dv-hint">Click the curve to add a point. Double-click a point to remove it.</p>
      </>}
    </EditSection>
  )
}

/** Shared plot: histogram, grid, curve path, live marker for the tone under the pointer. */
function Plot({ tone, color, children, band, ...svg }: { tone(x: number): number; color: string; band?: readonly [number, number] | null } & React.ComponentProps<'svg'>) {
  const cv = useRef<HTMLCanvasElement>(null), mark = useRef<SVGGElement>(null)
  useEffect(() => onHistogram((h) => {
    const c = cv.current; if (!c) return
    const g = c.getContext('2d')!; c.width = 256; c.height = 100; g.fillStyle = '#ffffff17'
    let m = 1; for (let i = 2; i < 254; i++) m = Math.max(m, h.l[i])
    for (let i = 0; i < 256; i++) { const v = Math.min(1, Math.sqrt(h.l[i] / m)) * 100; g.fillRect(i, 100 - v, 1, v) }
  }), [])
  useEffect(() => onReadout((r) => {
    const el = mark.current; if (!el) return
    el.style.display = r ? '' : 'none'
    if (r) { const x = luma(r.rgb); el.setAttribute('transform', `translate(${x * 100} ${100 - x * 100})`) }
  }), [])
  const d = useMemo(() => { let s = ''; for (let i = 0; i <= 100; i++) s += `${i ? 'L' : 'M'}${i} ${(100 - clamp(tone(i / 100), 0, 1) * 100).toFixed(2)}`; return s }, [tone])
  return (
    <div className="dv-curve" style={{ height: 200 }}>
      <canvas ref={cv} />
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" {...svg}>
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

/** point i moved to (x, y), kept between its neighbours */
const moved = (pts: CurvePoints, i: number, x: number, y: number) =>
  pts.map((p, k) => (k === i ? [clamp(x, i ? pts[i - 1][0] + 0.01 : 0, i < pts.length - 1 ? pts[i + 1][0] - 0.01 : 1), clamp(y, 0, 1)] : p)) as CurvePoints
const near = (pts: CurvePoints, [x, y]: Pt, d: number) => pts.findIndex((p) => Math.hypot(p[0] - x, p[1] - y) < d)

function Points({ ch }: { ch: Channel }) {
  const pts = useDevelop((s) => s.edit.curve[ch])
  const svg = useRef<SVGSVGElement>(null)
  const [sel, setSel] = useState<number | null>(null)
  const [read, setRead] = useState<Pt | null>(null)
  const put = (p: CurvePoints) => live((e) => ({ ...e, curve: { ...e.curve, [ch]: p } }))
  const at = (e: { clientX: number; clientY: number }): Pt => { const [x, y] = localPart(svg.current!, e); return [x, 1 - y] }
  const y = useMemo(() => evalCurve(pts), [pts])
  const commit = () => dev().commit(NAME[ch])
  const down = useDrag((e) => {
    const cur = dev().edit.curve[ch], [mx, my] = at(e)
    let i = near(cur, [mx, my], 0.05), base = cur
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
    const start = base[i]
    return {
      move(ev, dx, dy) {
        const r = svg.current!.getBoundingClientRect(), k = ev.shiftKey ? 0.25 : 1
        const end = i === 0 || i === base.length - 1
        const out = !end && (ev.clientY < r.top - 30 || ev.clientY > r.bottom + 30 || ev.clientX < r.left - 30 || ev.clientX > r.right + 30)
        const next = moved(base, i, start[0] + (dx * k) / r.width, start[1] - (dy * k) / r.height)
        setRead(out ? null : next[i])
        put(out ? base.filter((_, k) => k !== i) : next)
      },
      up() { setRead(null); commit() },
    }
  })
  /** an end point can't go: it returns to its corner */
  const remove = (i: number) => {
    const end = i === 0 || i === pts.length - 1, corner = i ? 1 : 0
    put(end ? moved(pts, i, corner, corner) : pts.filter((_, k) => k !== i)); commit()
    if (!end) setSel(null)
  }
  const key = (e: React.KeyboardEvent) => {
    if (sel === null || !pts[sel]) return
    const s = e.shiftKey ? 0.04 : 0.004
    const d = ({ ArrowUp: [0, s], ArrowDown: [0, -s], ArrowLeft: [-s, 0], ArrowRight: [s, 0] } as Record<string, number[]>)[e.key]
    if (d) { put(moved(pts, sel, pts[sel][0] + d[0], pts[sel][1] + d[1])); commit() }
    else if (e.key === 'Delete' || e.key === 'Backspace') remove(sel)
    else return
    e.preventDefault(); e.stopPropagation()
  }
  const p = read ?? (sel !== null ? pts[sel] : null)
  return (
    <div className="dv-curvebox" tabIndex={0} role="group" aria-label={`${NAME[ch]}, ${pts.length} points. Arrow keys move the selected point.`} onKeyDown={key} onDoubleClick={(e) => { const i = near(pts, at(e), 0.06); if (i >= 0) remove(i) }}>
      <Plot tone={y} color={COLOR[ch]} ref={svg} onPointerDown={down}>
        {pts.map((q, i) => <i key={i} className={cx('pt', i === sel && 'on')} style={{ left: `${q[0] * 100}%`, top: `${100 - q[1] * 100}%` }} />)}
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
  const at = (e: React.PointerEvent) => regionAt(localPart(svg.current!, e)[0])
  const down = useDrag((e) => {
    const k = at(e), s = dev().edit.curve.parametric[k]
    setHot(k)
    return { move: (ev, _dx, dy) => patch(`curve.parametric.${k}`, Math.round(clamp(s - dy * 0.8 * (ev.shiftKey ? 0.25 : 1), -100, 100)), k, false), up: () => dev().commit(`Curve ${k}`) }
  })
  return <>
    <Plot tone={y} color="#e8e8e8" ref={svg} onPointerDown={down} onPointerMove={(e) => !e.buttons && setHot(at(e))} onPointerLeave={() => setHot(null)} band={hot && PARAM_REGIONS[hot]} />
    {(['highlights', 'lights', 'darks', 'shadows'] as Region[]).map((k) => <div key={k} onPointerEnter={() => setHot(k)} onPointerLeave={() => setHot(null)}><Param p={`curve.parametric.${k}`} label={k[0].toUpperCase() + k.slice(1)} name={`Curve ${k}`} /></div>)}
  </>
}
