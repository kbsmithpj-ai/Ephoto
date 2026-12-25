import { useEffect, useRef, useState } from 'react'
import { Blend, Box, Brush, Circle, Cloud, Eye, EyeOff, FlipHorizontal2, Image, Minus, MoreHorizontal, Palette, Plus, ScanFace, Smile, Sun, User, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { aiMaskCache, useDevelop } from '../../state/develop'
import { aiMaskKey } from '../../engine/types'
import type { LocalAdjust, Mask, MaskComponent, MaskShape } from '../../types/edits'
import { LOCAL_ZERO, uid } from '../../types/edits'
import { Button, IconButton, Slider, TextField, Toggle, useMenu, type MenuItem } from '../../ui/kit'
import { addMask, deleteMask, dev, mapComponent, mapMask, shapeName, SHAPE_NAME, ui } from '../actions'
import { SubHead } from '../params'
import { useUi } from '../ui'
import { useSession } from '../view'
import { peek, placeShape } from './MaskOverlay'

type Kind = 'subject' | 'sky' | 'background' | 'skin' | 'face' | 'object' | 'brush' | 'linear' | 'radial' | 'luminance' | 'color'
const ICON: Record<Kind, ReactNode> = {
  subject: <User size={15} />, sky: <Cloud size={15} />, background: <Image size={15} />, skin: <Smile size={15} />, face: <ScanFace size={15} />, object: <Box size={15} />,
  brush: <Brush size={15} />, linear: <LinearIcon />, radial: <Circle size={15} />, luminance: <Sun size={15} />, color: <Palette size={15} />,
}
function LinearIcon() { return <svg width="15" height="15" viewBox="0 0 15 15" fill="currentColor"><rect x="1" y="1" width="13" height="4" rx="1" /><rect x="1" y="6" width="13" height="3" opacity=".55" /><rect x="1" y="10" width="13" height="4" rx="1" opacity=".22" /></svg> }
const AUTO: Kind[] = ['subject', 'sky', 'background', 'skin', 'face', 'object'], MANUAL: Kind[] = ['brush', 'linear', 'radial', 'luminance', 'color']
const KEYS: Partial<Record<Kind, string>> = { brush: 'K', linear: 'M', radial: 'Shift M' }
const HINT: Partial<Record<Kind, string>> = {
  object: 'Click the object you want to select.', color: 'Click a color in the photo. Shift-click adds more.', linear: 'Drag from where the effect is full to where it ends. Shift keeps it level.',
  radial: 'Drag out from the center. Shift makes a circle.', brush: 'Paint over the area. Alt erases, Shift-click draws a line, the wheel changes size.',
}
const QUICK: { name: string; shape: Kind; adjust: Partial<LocalAdjust>; tip: string }[] = [
  { name: 'Soften skin', shape: 'skin', adjust: { texture: -38, clarity: -14, shadows: 6 }, tip: 'Smooths skin and leaves eyes and hair crisp' },
  { name: 'Brighten face', shape: 'face', adjust: { exposure: 0.4, shadows: 12, contrast: -4 }, tip: 'Lifts faces that fell into shadow' },
  { name: 'Darker sky', shape: 'sky', adjust: { exposure: -0.55, highlights: -35, dehaze: 14, saturation: 10 }, tip: 'Brings back depth and cloud detail' },
  { name: 'Pop subject', shape: 'subject', adjust: { exposure: 0.25, contrast: 8, clarity: 12, texture: 8, saturation: 6 }, tip: 'Separates the subject from what is behind it' },
  { name: 'Quiet background', shape: 'background', adjust: { exposure: -0.45, saturation: -18, clarity: -12 }, tip: 'Darkens and mutes everything but the subject' },
]
const autoShape = (k: Kind): MaskShape | null => (k === 'luminance' ? { type: 'luminance', lo: 0.6, hi: 1, feather: 0.2 } : AUTO.includes(k) && k !== 'object' ? { type: 'ai', kind: k as 'subject' } : null)

/** Create a mask, or add to one. Shapes that need a place on the photo wait for the user to draw. */
export function startMask(k: Kind, maskId: string | null = null, op: MaskComponent['op'] = 'add') {
  const d = { kind: k as 'brush', maskId, op }
  const s = autoShape(k)
  if (s) { ui().set({ drawing: d }); placeShape(s); ui().set({ drawing: null }); peek(s.type === 'ai' ? 6000 : 1500); return }
  if (!maskId) dev().set({ activeMaskId: null })
  if (k === 'brush' && maskId) { const c = dev().edit.masks.find((m) => m.id === maskId)?.components.find((c) => c.id === ui().activeComponentId); if (c?.shape.type === 'brush' && c.op !== op) ui().set({ activeComponentId: null }) }
  ui().set({ drawing: d })
}

export function MaskPanel() {
  const masks = useDevelop((s) => s.edit.masks), active = useDevelop((s) => s.activeMaskId), drawing = useUi((s) => s.drawing), overlay = useUi((s) => s.maskOverlay)
  const [adding, setAdding] = useState(false)
  const busy = useSession((s) => s.busy.mask), was = useRef(false)
  useEffect(() => { if (was.current && !busy && ui().maskPeek) peek(1400); was.current = busy }, [busy])
  const m = masks.find((x) => x.id === active), creating = !masks.length || adding || (!!drawing && !drawing.maskId)
  const make = (k: Kind) => { setAdding(false); startMask(k) }
  return (
    <div className="dv-tool">
      {creating ? <>
        <SubHead right={masks.length > 0 && <button type="button" className="dv-link" onClick={() => { setAdding(false); ui().set({ drawing: null }) }}>Cancel</button>}>New mask</SubHead>
        <Grid list={AUTO} on={drawing?.kind} onPick={make} />
        <Grid list={MANUAL} on={drawing?.kind} onPick={make} />
        {drawing && !drawing.maskId ? <p className="dv-hint">{HINT[drawing.kind]}</p> : <p className="dv-hint">A mask limits adjustments to part of the photo.</p>}
        {!drawing && <><SubHead>Quick fixes</SubHead><div className="dv-chips">{QUICK.map((q) => <button type="button" key={q.name} title={q.tip} onClick={() => { setAdding(false); addMask(autoShape(q.shape)!, q.name, q.adjust); peek(6000) }}>{q.name}</button>)}</div></>}
      </> : <div className="dv-btns"><Button size="sm" icon={<Plus size={14} />} onClick={() => { setAdding(true); ui().set({ drawing: null }) }}>New mask</Button></div>}
      {masks.length > 0 && <>
        <SubHead right={<label className="dv-mini"><Toggle label="Overlay (O)" checked={overlay} onChange={(v) => ui().set({ maskOverlay: v })} /></label>}>Masks</SubHead>
        <div className="dv-masks">{masks.map((x) => <MaskRow key={x.id} m={x} on={x.id === active} />)}</div>
      </>}
      {m && <Editor key={m.id} m={m} />}
      {!m && masks.length > 0 && !creating && <p className="dv-hint">Select a mask to adjust it.</p>}
    </div>
  )
}
function Grid({ list, on, onPick }: { list: Kind[]; on?: string; onPick(k: Kind): void }) {
  return <div className="dv-kinds">{list.map((k) => <button type="button" key={k} className={on === k ? 'on' : ''} title={KEYS[k] ? `${SHAPE_NAME[k]}  (${KEYS[k]})` : SHAPE_NAME[k]} onClick={() => onPick(k)}>{ICON[k]}<span>{{ linear: 'Linear', radial: 'Radial', luminance: 'Luminance', color: 'Color' }[k as string] ?? SHAPE_NAME[k]}</span></button>)}</div>
}

function MaskRow({ m, on }: { m: Mask; on: boolean }) {
  const menu = useMenu(), [name, setName] = useState<string | null>(null)
  const rename = () => { if (name?.trim() && name.trim() !== m.name) { mapMask(m.id, (x) => ({ ...x, name: name.trim() })); dev().commit('Rename mask') } setName(null) }
  const items: MenuItem[] = [
    { label: 'Rename', onSelect: () => setName(m.name) },
    { label: 'Duplicate', onSelect: () => { const id = uid(); live0((ms) => ms.flatMap((x) => (x.id === m.id ? [x, { ...structuredClone(x), id, name: `${x.name} copy`, components: x.components.map((c) => ({ ...structuredClone(c), id: uid() })) }] : [x]))); dev().commit('Duplicate mask'); dev().set({ activeMaskId: id }) } },
    { label: 'Invert mask', checked: m.invert, onSelect: () => { mapMask(m.id, (x) => ({ ...x, invert: !x.invert })); dev().commit('Invert mask'); peek() } },
    { label: 'Reset adjustments', onSelect: () => { mapMask(m.id, (x) => ({ ...x, amount: 100, adjust: { ...LOCAL_ZERO } })); dev().commit('Reset mask adjustments') } },
    'sep', { label: 'Delete mask', danger: true, onSelect: () => deleteMask(m.id) },
  ]
  const select = () => { dev().set({ activeMaskId: on ? null : m.id }); ui().set({ activeComponentId: m.components[0]?.id ?? null, drawing: null }) }
  const k = m.components[0]?.shape, kind = k ? ((k.type === 'ai' ? k.kind : k.type) as Kind) : 'brush'
  return (
    <div className={`dv-mask${on ? ' on' : ''}${m.enabled ? '' : ' off'}`} onContextMenu={(e) => menu.open(e, items)}>
      {name !== null ? <div className="dv-grow" onBlur={rename}><TextField label="Mask name" hideLabel autoFocus value={name} onChange={setName} onCommit={rename} /></div>
        : <button type="button" className="dv-maskname" aria-expanded={on} onClick={select} onDoubleClick={() => setName(m.name)}>{ICON[kind]}<span>{m.name}</span></button>}
      <IconButton label={m.enabled ? 'Turn mask off' : 'Turn mask on'} onClick={() => { mapMask(m.id, (x) => ({ ...x, enabled: !x.enabled })); dev().commit(m.enabled ? 'Turn mask off' : 'Turn mask on') }}>{m.enabled ? <Eye size={14} /> : <EyeOff size={14} />}</IconButton>
      <IconButton label={`Options for ${m.name}`} onClick={(e) => menu.open(e, items)}><MoreHorizontal size={14} /></IconButton>
      {menu.node}
    </div>
  )
}
const live0 = (fn: (m: Mask[]) => Mask[]) => useDevelop.setState((s) => ({ edit: { ...s.edit, masks: fn(s.edit.masks) } }))

function Editor({ m }: { m: Mask }) {
  const drawing = useUi((s) => s.drawing), menu = useMenu(), compId = useUi((s) => s.activeComponentId)
  const comp = m.components.find((c) => c.id === compId) ?? (m.components.length === 1 ? m.components[0] : undefined)
  const more = (op: MaskComponent['op']): MenuItem[] => [...AUTO, ...MANUAL].map((k) => ({ label: SHAPE_NAME[k], onSelect: () => startMask(k, m.id, op) }))
  return <>
    <div className="dv-comps">
      {m.components.length > 1 && m.components.map((c, i) => <Component key={c.id} m={m} c={c} first={i === 0} on={c.id === comp?.id} />)}
      <div className="dv-btns">
        <Button size="sm" icon={<Plus size={13} />} onClick={(e) => menu.open(e, more('add'))}>Add</Button>
        <Button size="sm" icon={<Minus size={13} />} onClick={(e) => menu.open(e, more('subtract'))}>Subtract</Button>
        <Button size="sm" icon={<Blend size={13} />} onClick={(e) => menu.open(e, more('intersect'))}>Intersect</Button>
      </div>
      {drawing?.maskId === m.id && drawing.kind !== 'brush' && <p className="dv-hint">{HINT[drawing.kind]}</p>}
    </div>
    {comp && <ShapeOptions m={m} c={comp} />}
    <Local m={m} />
    {menu.node}
  </>
}

function Component({ m, c, first, on }: { m: Mask; c: MaskComponent; first: boolean; on: boolean }) {
  const ops = { add: 'Add', subtract: 'Subtract', intersect: 'Intersect' }
  const cycle = () => { const n = { add: 'subtract', subtract: 'intersect', intersect: 'add' }[c.op] as MaskComponent['op']; mapComponent(m.id, c.id, (x) => ({ ...x, op: n })); dev().commit(`${ops[n]} ${shapeName(c.shape).toLowerCase()}`); peek() }
  return (
    <div className={on ? 'dv-comp on' : 'dv-comp'}>
      {!first && <button type="button" className="dv-op" title={`${ops[c.op]}. Click to change.`} onClick={cycle}>{c.op === 'add' ? <Plus size={12} /> : c.op === 'subtract' ? <Minus size={12} /> : <Blend size={12} />}</button>}
      <button type="button" className="dv-maskname" onClick={() => ui().set({ activeComponentId: c.id, drawing: c.shape.type === 'brush' ? { kind: 'brush', maskId: m.id, op: c.op } : null })}>{shapeName(c.shape)}</button>
      <IconButton label="Invert this part" active={c.invert} onClick={() => { mapComponent(m.id, c.id, (x) => ({ ...x, invert: !x.invert })); dev().commit('Invert mask part'); peek() }}><FlipHorizontal2 size={13} /></IconButton>
      <IconButton label="Remove this part" onClick={() => { if (m.components.length === 1) return deleteMask(m.id); mapMask(m.id, (x) => ({ ...x, components: x.components.filter((y) => y.id !== c.id) })); dev().commit(`Remove ${shapeName(c.shape).toLowerCase()}`) }}><X size={13} /></IconButton>
    </div>
  )
}

/** Hide the red overlay while an adjustment moves, so the effect is visible. */
let restore = false
const adjusting = (on: boolean) => { if (on) { restore = ui().maskOverlay; if (restore || ui().maskPeek) ui().set({ maskOverlay: false, maskPeek: false }) } else if (restore) { ui().set({ maskOverlay: true }); restore = false } }

function ShapeOptions({ m, c }: { m: Mask; c: MaskComponent }) {
  const s = c.shape, b = useUi((x) => x.brush), drawing = useUi((x) => x.drawing)
  const put = (p: object) => { ui().set({ maskPeek: true }); mapComponent(m.id, c.id, (x) => ({ ...x, shape: { ...x.shape, ...p } as MaskShape })) }
  const pct = (label: string, k: string, v: number, d: number, min = 0) => <Slider label={label} value={Math.round(v * 100)} min={min} max={100} defaultValue={d} onChange={(x) => put({ [k]: x / 100 })} onCommit={() => { dev().commit(`Mask ${label.toLowerCase()}`); peek(700) }} />
  if (s.type === 'brush') {
    const on = drawing?.kind === 'brush' && drawing.maskId === m.id
    return <div className="dv-shape">
      <div className="dv-btns"><Button size="sm" icon={<Brush size={13} />} className={on && !b.erase ? 'on' : ''} onClick={() => { ui().patch('brush', { erase: false }); ui().set({ activeComponentId: c.id, drawing: { kind: 'brush', maskId: m.id, op: c.op } }) }}>Paint</Button>
        <Button size="sm" className={on && b.erase ? 'on' : ''} onClick={() => { ui().patch('brush', { erase: true }); ui().set({ activeComponentId: c.id, drawing: { kind: 'brush', maskId: m.id, op: c.op } }) }}>Erase</Button></div>
      <BrushOptions />
    </div>
  }
  if (s.type === 'radial') return <div className="dv-shape">{pct('Feather', 'feather', s.feather, 50)}</div>
  if (s.type === 'luminance') return <div className="dv-shape">
    <Slider label="From" value={Math.round(s.lo * 100)} min={0} max={100} defaultValue={0} track="linear-gradient(90deg,#000,#fff)" onChange={(v) => put({ lo: Math.min(v / 100, s.hi) })} onCommit={() => { dev().commit('Luminance range'); peek(700) }} />
    <Slider label="To" value={Math.round(s.hi * 100)} min={0} max={100} defaultValue={100} track="linear-gradient(90deg,#000,#fff)" onChange={(v) => put({ hi: Math.max(v / 100, s.lo) })} onCommit={() => { dev().commit('Luminance range'); peek(700) }} />
    {pct('Softness', 'feather', s.feather, 20)}</div>
  if (s.type === 'color') return <div className="dv-shape">{pct('Range', 'tolerance', s.tolerance, 35, 1)}<Button size="sm" onClick={() => ui().set({ activeComponentId: c.id, drawing: { kind: 'color', maskId: m.id, op: c.op } })}>Pick another color</Button></div>
  if (s.type === 'ai') return <AiHint shape={s} />
  return null
}
/** Says so when an automatic mask found nothing or is a guess, instead of leaving the user to notice. */
function AiHint({ shape }: { shape: MaskShape & { type: 'ai' } }) {
  const id = useDevelop((s) => s.photoId)
  useSession((s) => s.busy.mask) // the mask arrives while this is on screen
  const found = aiMaskCache.get(`${id}/${aiMaskKey(shape.kind, shape.point)}`), what = AI_NAME[shape.kind]
  if (!found || found.confidence >= 0.6) return null
  return <p className="dv-hint" role="status">{found.confidence < 0.1 ? `No clear ${what} found in this photo. A linear, radial or brush mask will work better.` : `This may not be the ${what}. Turn on Overlay (O) to check it, then use Add or Subtract to correct it.`}</p>
}
const AI_NAME: Record<string, string> = { sky: 'sky', subject: 'subject', background: 'background', skin: 'skin', face: 'face', object: 'object' }
export function BrushOptions() {
  const b = useUi((s) => s.brush)
  return <>
    <Slider label="Size" value={Math.round(Math.sqrt(b.size / 0.3) * 100)} min={1} max={100} defaultValue={41} title="[ and ], or the mouse wheel over the photo" onChange={(v) => ui().patch('brush', { size: (v / 100) ** 2 * 0.3 })} />
    <Slider label="Feather" value={Math.round(b.feather * 100)} min={0} max={100} defaultValue={60} onChange={(v) => ui().patch('brush', { feather: v / 100 })} />
    <Slider label="Flow" value={Math.round(b.flow * 100)} min={1} max={100} defaultValue={80} onChange={(v) => ui().patch('brush', { flow: v / 100 })} />
  </>
}

const GROUPS: [string, [keyof LocalAdjust, string, Partial<{ min: number; max: number; step: number; track: string }>?][]][] = [
  ['Light', [['exposure', 'Exposure', { min: -4, max: 4, step: 0.01 }], ['contrast', 'Contrast'], ['highlights', 'Highlights'], ['shadows', 'Shadows'], ['whites', 'Whites'], ['blacks', 'Blacks']]],
  ['Color', [['temp', 'Temperature', { track: 'linear-gradient(90deg,#4a7fc4,#8a8f96,#d9a441)' }], ['tint', 'Tint', { track: 'linear-gradient(90deg,#4f9a57,#777,#b65aa6)' }], ['saturation', 'Saturation'], ['hue', 'Hue', { min: -180, max: 180 }], ['colorHue', 'Tint color', { min: 0, max: 360, track: 'linear-gradient(90deg,#c44,#cc4,#4c4,#4cc,#44c,#c4c,#c44)' }], ['colorSat', 'Tint strength', { min: 0, max: 100 }]]],
  ['Detail', [['texture', 'Texture'], ['clarity', 'Clarity'], ['dehaze', 'Dehaze'], ['sharpness', 'Sharpness'], ['noise', 'Noise reduction']]],
]
function Local({ m }: { m: Mask }) {
  const busy = useRef(false)
  const start = () => { if (!busy.current) { busy.current = true; adjusting(true) } }
  const end = (l: string) => { busy.current = false; adjusting(false); dev().commit(`${m.name}: ${l.toLowerCase()}`) }
  return <>
    <SubHead right={<button type="button" className="dv-link" onClick={() => { mapMask(m.id, (x) => ({ ...x, amount: 100, adjust: { ...LOCAL_ZERO } })); dev().commit('Reset mask adjustments') }}>Reset</button>}>Adjustments</SubHead>
    <Slider label="Amount" value={m.amount} min={0} max={200} defaultValue={100} format={(v) => `${v}%`} title="Scales every adjustment in this mask" onChange={(amount) => { start(); mapMask(m.id, (x) => ({ ...x, amount })) }} onCommit={() => end('Amount')} />
    {GROUPS.map(([g, list]) => <div key={g}><SubHead>{g}</SubHead>{list.map(([k, label, o]) => <Slider key={k} label={label} value={m.adjust[k]} min={o?.min ?? -100} max={o?.max ?? 100} step={o?.step} track={o?.track} onChange={(v) => { start(); mapMask(m.id, (x) => ({ ...x, adjust: { ...x.adjust, [k]: v } })) }} onCommit={() => end(label)} />)}</div>)}
  </>
}
