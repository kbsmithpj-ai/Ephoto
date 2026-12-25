/** Detail, lens, transform, effects and calibration. */
import { useDevelop } from '../../state/develop'
import { Button, percent } from '../../ui/kit'
import { ui } from '../actions'
import { constrainNow } from '../view'
import { cap, EditSection, Param, ParamToggle, Percent, SubHead, TINT_TRACK } from '../params'
import { track } from './Mixer'

export function Detail() {
  return (
    <EditSection id="detail" title="Detail" keys={['detail']}>
      <SubHead>Sharpening</SubHead>
      <Param p="detail.sharpen.amount" min={0} max={150} name="Sharpening" />
      <Param p="detail.sharpen.radius" min={0.5} max={3} step={0.1} name="Sharpen radius" />
      <Percent p="detail.sharpen.detail" name="Sharpen detail" />
      <Percent p="detail.sharpen.masking" name="Sharpen masking" title="Limits sharpening to edges. While you drag, white areas are sharpened and black areas are left alone." onActive={(on) => ui().set({ sharpenView: on })} />
      <SubHead>Noise reduction</SubHead>
      <Percent p="detail.noise.luminance" name="Luminance noise" />
      <Percent p="detail.noise.lumDetail" label="Luminance detail" />
      <Percent p="detail.noise.color" name="Color noise" />
      <Percent p="detail.noise.colorDetail" label="Color detail" name="Color noise detail" />
      <p className="dv-hint">Judge sharpening and noise at 100%. Press Z to jump there.</p>
    </EditSection>
  )
}
export function Lens() {
  const lens = useDevelop((s) => s.info?.lens ?? null), on = useDevelop((s) => s.edit.lens.profile)
  return (
    <EditSection id="lens" title="Lens corrections" keys={['lens']}>
      <ParamToggle p="lens.profile" label="Use lens profile" />
      <p className="dv-hint">{lens ? lens.name : 'This file carries no lens profile. Use the manual controls below.'}</p>
      {lens && <>
        <Param p="lens.distortion" min={0} max={200} format={percent} disabled={!on} />
        <Param p="lens.vignetting" min={0} max={200} format={percent} disabled={!on} />
      </>}
      <ParamToggle p="lens.ca" label="Remove chromatic aberration" />
      <Percent p="lens.defringe" title="Removes purple and green edges on high-contrast detail" />
      <SubHead>Manual</SubHead>
      <Param p="lens.manualDistortion" label="Distortion" name="Manual distortion" />
      <Param p="lens.manualVignette" label="Vignetting" name="Manual vignetting" />
    </EditSection>
  )
}
export function Transform() {
  return (
    <EditSection id="transform" title="Transform" keys={['transform']}>
      <Param p="transform.vertical" title="Correct converging verticals" />
      <Param p="transform.horizontal" />
      <Param p="transform.rotate" min={-10} max={10} step={0.1} format={(v) => `${v.toFixed(1)}°`} />
      <Param p="transform.aspect" />
      <Param p="transform.scale" min={50} max={150} format={percent} />
      <Param p="transform.offsetX" label="Offset X" />
      <Param p="transform.offsetY" label="Offset Y" />
      <Button size="sm" onClick={constrainNow}>Crop away empty edges</Button>
    </EditSection>
  )
}
export function Effects() {
  const vig = useDevelop((s) => s.edit.effects.vignette.amount !== 0), grain = useDevelop((s) => s.edit.effects.grain.amount !== 0)
  return (
    <EditSection id="effects" title="Effects" keys={['effects']}>
      <Param p="effects.vignette.amount" label="Vignette" title="Follows the crop. Left darkens, right lightens." />
      {vig && <div className="dv-indent">
        <Percent p="effects.vignette.midpoint" name="Vignette midpoint" />
        <Param p="effects.vignette.roundness" name="Vignette roundness" />
        <Percent p="effects.vignette.feather" name="Vignette feather" />
        <Percent p="effects.vignette.highlights" label="Protect highlights" />
      </div>}
      <Percent p="effects.grain.amount" label="Grain" />
      {grain && <div className="dv-indent">
        <Percent p="effects.grain.size" name="Grain size" />
        <Percent p="effects.grain.roughness" name="Grain roughness" />
      </div>}
      <Percent p="effects.halation" title="Red-orange glow around bright edges, like film without an anti-halation layer" />
      <Percent p="effects.bloom" title="Soft glow around highlights" />
      <Percent p="effects.fade" title="Lifts the blacks for a matte print look" />
    </EditSection>
  )
}
export function Calibration() {
  return (
    <EditSection id="calibration" title="Calibration" keys={['calibration']}>
      <Param p="calibration.shadowTint" label="Shadow tint" track={TINT_TRACK} />
      {(['red', 'green', 'blue'] as const).map((c) => <div key={c}>
        <SubHead>{cap(c)} primary</SubHead>
        <Param p={`calibration.${c}Hue`} label="Hue" name={`${cap(c)} primary hue`} track={track('hue', c)} />
        <Param p={`calibration.${c}Sat`} label="Saturation" name={`${cap(c)} primary saturation`} track={track('sat', c)} />
      </div>)}
    </EditSection>
  )
}
