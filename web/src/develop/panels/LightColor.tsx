import { useEffect, useState } from 'react'
import { Pipette } from 'lucide-react'
import { LOOKS } from '../../looks'
import { useDevelop } from '../../state/develop'
import { same, type EditParams } from '../../types/edits'
import { Button, IconButton, Segmented, Select, Slider } from '../../ui/kit'
import { autoTone, autoWb, dev, setTool, ui } from '../actions'
import { cap, EditSection, LookStrength, Param, Row, SubHead, TINT_TRACK } from '../params'
import { TempSlider } from '../controls/TempSlider'
import { panels } from '../ui'

const WB: Record<string, [temp: number, tint: number]> = { daylight: [5500, 10], cloudy: [6500, 10], shade: [7500, 10], tungsten: [2850, 0], fluorescent: [3800, 21], flash: [5500, 0] }
const wbId = (wb: EditParams['wb']) => (wb.mode !== 'custom' ? wb.mode : Object.keys(WB).find((k) => same(WB[k], [wb.temp, wb.tint])) ?? 'custom')

function WhiteBalance() {
  const wb = useDevelop((s) => s.edit.wb), info = useDevelop((s) => s.info), picking = useDevelop((s) => s.tool === 'wbPicker')
  const cur = wb.mode === 'asShot' && info ? info.asShot : wb, now = { temp: Math.round(cur.temp), tint: Math.round(cur.tint) }, id = wbId(wb)
  const pick = (v: string) => {
    if (v === 'asShot') dev().update({ wb: { mode: 'asShot', ...now } }, 'White balance as shot')
    else if (v === 'auto') autoWb()
    else if (WB[v]) { const [temp, tint] = WB[v]; dev().update({ wb: { mode: 'custom', temp, tint } }, `White balance ${v}`) }
  }
  const put = (k: 'temp' | 'tint', v: number) => dev().update({ wb: { mode: 'custom', ...now, [k]: v } }, 'White balance', { commit: false })
  return <>
    <Row label="White balance">
      <Select label="White balance preset" value={id} onChange={pick} options={{ asShot: 'As shot', auto: 'Auto', ...Object.fromEntries(Object.keys(WB).map((k) => [k, cap(k)])), ...(id === 'custom' && { custom: 'Custom' }) }} />
      <IconButton label="Pick a neutral from the photo" keys="W" active={picking} onClick={() => setTool('wbPicker')}><Pipette size={15} /></IconButton>
    </Row>
    <TempSlider value={cur.temp} def={info?.asShot.temp ?? 5500} onChange={(v) => put('temp', v)} onCommit={(v) => dev().commit(`Temperature ${v} K`)} />
    <Slider label="Tint" value={now.tint} min={-150} max={150} defaultValue={Math.round(info?.asShot.tint ?? 0)} track={TINT_TRACK} onChange={(v) => put('tint', v)} onCommit={(v) => dev().commit(`Tint ${v}`)} />
  </>
}

function LookRow() {
  const id = useDevelop((s) => s.edit.look.id), film = useDevelop((s) => s.info?.filmSimulation)
  const name = (x: string) => LOOKS.find((l) => l.id === x)?.name ?? x
  return <>
    <Row label="Film look">
      <button type="button" className="dv-lookbtn" title="Browse all looks" onClick={() => { ui().set({ leftTab: 'looks' }); panels.show('left') }}>{id === 'auto' ? `${name(film ?? 'standard')} (camera)` : name(id)}</button>
    </Row>
    {id !== 'standard' && <LookStrength />}
  </>
}

let held = false
const clipWhileAlt = (which: 'shadows' | 'highlights') => (on: boolean) => {
  if (on ? !ui().altHeld : !held) return
  held = on; dev().set({ clipping: { ...dev().clipping, [which]: on } })
}

export function LightColor() {
  const bw = useDevelop((s) => s.edit.bw.enabled)
  const [busy, setBusy] = useState(false), photoId = useDevelop((s) => s.photoId)
  useEffect(() => setBusy(false), [photoId])
  return (
    <EditSection id="light" title="Light & color" keys={['basic', 'wb', 'bw', 'look']} actions={<Button size="sm" disabled={busy} title="Balance exposure and tone for this photo" onClick={() => { setBusy(true); void autoTone().finally(() => setBusy(false)) }}>{busy ? 'Working…' : 'Auto'}</Button>}>
      <Segmented label="Treatment" value={bw ? 'bw' : 'color'} options={[{ value: 'color', label: 'Color' }, { value: 'bw', label: 'Black & white', title: 'V' }]} onChange={(v) => dev().update({ bw: { enabled: v === 'bw' } }, v === 'bw' ? 'Black & white' : 'Color')} />
      <LookRow />
      <WhiteBalance />
      <SubHead>Light</SubHead>
      <Param p="basic.exposure" min={-5} max={5} step={0.01} />
      <Param p="basic.contrast" />
      <Param p="basic.highlights" />
      <Param p="basic.shadows" />
      <Param p="basic.whites" title="Hold Alt while dragging to see clipped highlights" onActive={clipWhileAlt('highlights')} />
      <Param p="basic.blacks" title="Hold Alt while dragging to see clipped shadows" onActive={clipWhileAlt('shadows')} />
      <SubHead>Presence</SubHead>
      <Param p="basic.texture" title="Fine detail such as skin, fabric and foliage" />
      <Param p="basic.clarity" title="Midtone contrast" />
      <Param p="basic.dehaze" title="Cut or add haze" />
      <Param p="basic.vibrance" title="Boosts muted colors first and protects skin" disabled={bw} />
      <Param p="basic.saturation" disabled={bw} />
    </EditSection>
  )
}
