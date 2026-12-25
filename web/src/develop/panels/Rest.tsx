/** Detail, lens, transform, effects and calibration. */
import { useDevelop } from '../../state/develop'
import { Button } from '../../ui/kit'
import { ui } from '../actions'
import { constrainNow } from '../view'
import { EditSection, Param, ParamToggle, Percent, percent, SubHead, TINT_TRACK } from '../params'

export function Detail() {
  return (
    <EditSection id="detail" title="Detail" keys={['detail']}>
      <SubHead>Sharpening</SubHead>
      <Param p="detail.sharpen.amount" label="Amount" min={0} max={150} name="Sharpening" />
      <Param p="detail.sharpen.radius" label="Radius" min={0.5} max={3} step={0.1} name="Sharpen radius" />
      <Percent p="detail.sharpen.detail" label="Detail" name="Sharpen detail" />
      <Percent p="detail.sharpen.masking" label="Masking" name="Sharpen masking" title="Limits sharpening to edges. While you drag, white areas are sharpened and black areas are left alone." onActive={(on) => ui().set({ sharpenView: on })} />
      <SubHead>Noise reduction</SubHead>
      <Percent p="detail.noise.luminance" label="Luminance" name="Luminance noise" />
      <Percent p="detail.noise.lumDetail" label="Luminance detail" />
      <Percent p="detail.noise.color" label="Color" name="Color noise" />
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
        <Param p="lens.distortion" label="Distortion" min={0} max={200} format={percent} disabled={!on} />
        <Param p="lens.vignetting" label="Vignetting" min={0} max={200} format={percent} disabled={!on} />
      </>}
      <ParamToggle p="lens.ca" label="Remove chromatic aberration" />
      <Percent p="lens.defringe" label="Defringe" title="Removes purple and green edges on high-contrast detail" />
      <SubHead>Manual</SubHead>
      <Param p="lens.manualDistortion" label="Distortion" name="Manual distortion" />
      <Param p="lens.manualVignette" label="Vignetting" name="Manual vignetting" />
    </EditSection>
  )
}
export function Transform() {
  return (
    <EditSection id="transform" title="Transform" keys={['transform']}>
      <Param p="transform.vertical" label="Vertical" title="Correct converging verticals" />
      <Param p="transform.horizontal" label="Horizontal" />
      <Param p="transform.rotate" label="Rotate" min={-10} max={10} step={0.1} format={(v) => `${v.toFixed(1)}°`} />
      <Param p="transform.aspect" label="Aspect" />
      <Param p="transform.scale" label="Scale" min={50} max={150} format={percent} />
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
        <Percent p="effects.vignette.midpoint" label="Midpoint" name="Vignette midpoint" />
        <Param p="effects.vignette.roundness" label="Roundness" name="Vignette roundness" />
        <Percent p="effects.vignette.feather" label="Feather" name="Vignette feather" />
        <Percent p="effects.vignette.highlights" label="Protect highlights" />
      </div>}
      <Percent p="effects.grain.amount" label="Grain" />
      {grain && <div className="dv-indent">
        <Percent p="effects.grain.size" label="Size" name="Grain size" />
        <Percent p="effects.grain.roughness" label="Roughness" name="Grain roughness" />
      </div>}
      <Percent p="effects.halation" label="Halation" title="Red-orange glow around bright edges, like film without an anti-halation layer" />
      <Percent p="effects.bloom" label="Bloom" title="Soft glow around highlights" />
      <Percent p="effects.fade" label="Fade" title="Lifts the blacks for a matte print look" />
    </EditSection>
  )
}
export function Calibration() {
  const pairs = [['red', 'Red', '#c14fa1,#d9463f,#dd8436', '#d9463f'], ['green', 'Green', '#b9b53f,#5fa84d,#46a9a4', '#5fa84d'], ['blue', 'Blue', '#46a9a4,#4778cf,#8159c9', '#4778cf']] as const
  return (
    <EditSection id="calibration" title="Calibration" keys={['calibration']}>
      <Param p="calibration.shadowTint" label="Shadow tint" track={TINT_TRACK} />
      {pairs.map(([k, n, g, c]) => <div key={k}>
        <SubHead>{n} primary</SubHead>
        <Param p={`calibration.${k}Hue`} label="Hue" name={`${n} primary hue`} track={`linear-gradient(90deg,${g})`} />
        <Param p={`calibration.${k}Sat`} label="Saturation" name={`${n} primary saturation`} track={`linear-gradient(90deg,#7a7a7a,${c})`} />
      </div>)}
    </EditSection>
  )
}
