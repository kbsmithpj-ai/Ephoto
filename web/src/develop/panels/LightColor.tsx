import { useEffect, useState } from 'react'
import { Pipette } from 'lucide-react'
import { LOOKS } from '../../looks'
import { useDevelop } from '../../state/develop'
import type { EditParams } from '../../types/edits'
import { Button, IconButton, Segmented, Select, Slider } from '../../ui/kit'
import { autoTone, autoWb, dev, setTool, ui } from '../actions'
import { EditSection, Param, SubHead } from '../params'
import { TempSlider } from '../controls/TempSlider'

const WB: { id: string; label: string; temp: number; tint: number }[] = [
  { id: 'daylight', label: 'Daylight', temp: 5500, tint: 10 }, { id: 'cloudy', label: 'Cloudy', temp: 6500, tint: 10 },
  { id: 'shade', label: 'Shade', temp: 7500, tint: 10 }, { id: 'tungsten', label: 'Tungsten', temp: 2850, tint: 0 },
  { id: 'fluorescent', label: 'Fluorescent', temp: 3800, tint: 21 }, { id: 'flash', label: 'Flash', temp: 5500, tint: 0 },
]
const wbId = (wb: EditParams['wb']) => (wb.mode !== 'custom' ? wb.mode : WB.find((p) => p.temp === wb.temp && p.tint === wb.tint)?.id ?? 'custom')

function WhiteBalance() {
  const wb = useDevelop((s) => s.edit.wb), info = useDevelop((s) => s.info), picking = useDevelop((s) => s.tool === 'wbPicker')
  const cur = wb.mode === 'asShot' && info ? info.asShot : wb
  const id = wbId(wb)
  const pick = (v: string) => {
    if (v === 'asShot') dev().update({ wb: { mode: 'asShot', temp: Math.round(cur.temp), tint: Math.round(cur.tint) } }, 'White balance as shot')
    else if (v === 'auto') autoWb()
    else { const p = WB.find((x) => x.id === v); if (p) dev().update({ wb: { mode: 'custom', temp: p.temp, tint: p.tint } }, `White balance ${p.label.toLowerCase()}`) }
  }
  const put = (k: 'temp' | 'tint', v: number) => dev().update({ wb: { mode: 'custom', temp: Math.round(cur.temp), tint: Math.round(cur.tint), [k]: v } }, 'White balance', { commit: false })
  return <>
    <div className="dv-row">
      <span className="dv-lab">White balance</span>
      <Select label="White balance preset" value={id} onChange={pick} options={[{ value: 'asShot', label: 'As shot' }, { value: 'auto', label: 'Auto' }, ...WB.map((p) => ({ value: p.id, label: p.label })), ...(id === 'custom' ? [{ value: 'custom', label: 'Custom' }] : [])]} />
      <IconButton label="Pick a neutral from the photo" keys="W" active={picking} onClick={() => setTool('wbPicker')}><Pipette size={15} /></IconButton>
    </div>
    <TempSlider value={cur.temp} def={info?.asShot.temp ?? 5500} onChange={(v) => put('temp', v)} onCommit={(v) => dev().commit(`Temperature ${v} K`)} />
    <Slider label="Tint" value={Math.round(cur.tint)} min={-150} max={150} defaultValue={Math.round(info?.asShot.tint ?? 0)} track="linear-gradient(90deg,#4f9a57,#777,#b65aa6)" onChange={(v) => put('tint', v)} onCommit={(v) => dev().commit(`Tint ${v}`)} />
  </>
}

function LookRow() {
  const id = useDevelop((s) => s.edit.look.id), film = useDevelop((s) => s.info?.filmSimulation)
  const name = (x: string) => LOOKS.find((l) => l.id === x)?.name ?? x
  return <>
    <div className="dv-row">
      <span className="dv-lab">Film look</span>
      <button type="button" className="dv-lookbtn" title="Browse all looks" onClick={() => ui().set({ left: true, leftTab: 'looks' })}>{id === 'auto' ? `${name(film ?? 'standard')} (camera)` : name(id)}</button>
    </div>
    {id !== 'standard' && <Param p="look.amount" label="Look strength" min={0} max={200} def={100} format={(v) => `${v}%`} />}
  </>
}

const clipWhileAlt = (which: 'shadows' | 'highlights') => (on: boolean) => {
  if (on && ui().altHeld) dev().set({ clipping: { ...dev().clipping, [which]: true } }), held = which
  if (!on && held) dev().set({ clipping: { ...dev().clipping, [held]: false } }), held = null
}
let held: 'shadows' | 'highlights' | null = null

export function LightColor() {
  const bw = useDevelop((s) => s.edit.bw.enabled)
  const [busy, setBusy] = useState(false)
  const photoId = useDevelop((s) => s.photoId)
  useEffect(() => setBusy(false), [photoId])
  return (
    <EditSection id="light" title="Light & color" keys={['basic', 'wb', 'bw', 'look']} actions={<Button size="sm" disabled={busy} title="Balance exposure and tone for this photo" onClick={() => { setBusy(true); void autoTone().finally(() => setBusy(false)) }}>{busy ? 'Working…' : 'Auto'}</Button>}>
      <Segmented label="Treatment" value={bw ? 'bw' : 'color'} options={[{ value: 'color', label: 'Color' }, { value: 'bw', label: 'Black & white', title: 'V' }]} onChange={(v) => dev().update({ bw: { enabled: v === 'bw' } }, v === 'bw' ? 'Black & white' : 'Color')} />
      <LookRow />
      <WhiteBalance />
      <SubHead>Light</SubHead>
      <Param p="basic.exposure" label="Exposure" min={-5} max={5} step={0.01} />
      <Param p="basic.contrast" label="Contrast" />
      <Param p="basic.highlights" label="Highlights" />
      <Param p="basic.shadows" label="Shadows" />
      <Param p="basic.whites" label="Whites" title="Hold Alt while dragging to see clipped highlights" onActive={clipWhileAlt('highlights')} />
      <Param p="basic.blacks" label="Blacks" title="Hold Alt while dragging to see clipped shadows" onActive={clipWhileAlt('shadows')} />
      <SubHead>Presence</SubHead>
      <Param p="basic.texture" label="Texture" title="Fine detail such as skin, fabric and foliage" />
      <Param p="basic.clarity" label="Clarity" title="Midtone contrast" />
      <Param p="basic.dehaze" label="Dehaze" title="Cut or add haze" />
      <Param p="basic.vibrance" label="Vibrance" title="Boosts muted colors first and protects skin" disabled={bw} />
      <Param p="basic.saturation" label="Saturation" disabled={bw} />
    </EditSection>
  )
}
