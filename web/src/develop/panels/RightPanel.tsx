import type { ReactNode } from 'react'
import { Bandage, Crop, SlidersHorizontal } from 'lucide-react'
import { useDevelop, type Tool } from '../../state/develop'
import { setTool } from '../actions'
import { CropPanel } from '../tools/CropTool'
import { HealPanel } from '../tools/HealPanel'
import { MaskPanel } from '../tools/MaskPanel'
import { Curve } from './Curve'
import { Grading } from './Grading'
import { Histogram } from './Histogram'
import { LightColor } from './LightColor'
import { Mixer } from './Mixer'
import { Calibration, Detail, Effects, Lens, Transform } from './Rest'

const MaskIcon = () => <svg width="17" height="17" viewBox="0 0 17 17" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="1.5" y="1.5" width="14" height="14" rx="2.5" /><circle cx="8.5" cy="8.5" r="3.6" fill="currentColor" stroke="none" /></svg>
const TOOLS: { t: Tool; label: string; keys: string; icon: ReactNode }[] = [
  { t: 'none', label: 'Edit', keys: 'Esc', icon: <SlidersHorizontal size={17} /> }, { t: 'crop', label: 'Crop', keys: 'R', icon: <Crop size={17} /> },
  { t: 'heal', label: 'Heal', keys: 'Q', icon: <Bandage size={17} /> }, { t: 'mask', label: 'Mask', keys: 'Shift W', icon: <MaskIcon /> },
]
export function RightPanel() {
  const tool = useDevelop((s) => s.tool), ready = useDevelop((s) => !!s.info)
  const heals = useDevelop((s) => s.edit.heals.length), masks = useDevelop((s) => s.edit.masks.length), crop = useDevelop((s) => !!s.edit.crop)
  const cur = tool === 'wbPicker' ? 'none' : tool, used: Partial<Record<Tool, boolean>> = { crop, heal: heals > 0, mask: masks > 0 }
  return (
    <aside className="dv-right" aria-label="Adjustments">
      <Histogram />
      <div className="dv-strip" role="tablist" aria-label="Tools">{TOOLS.map(({ t, label, keys, icon }) => <button type="button" role="tab" key={t} aria-selected={cur === t} title={`${label}  (${keys})`} className={cur === t ? 'on' : ''} disabled={!ready} onClick={() => { if (cur !== t) setTool(t === 'none' ? tool : t) }}>{icon}<span>{label}{used[t] && <b className="dv-dot" />}</span></button>)}</div>
      <div className="dv-scroll dv-sections" key={cur} inert={!ready}>
        {cur === 'none' && <><LightColor /><Curve /><Mixer /><Grading /><Detail /><Lens /><Transform /><Effects /><Calibration /></>}
        {cur === 'crop' && <CropPanel />}
        {cur === 'heal' && <HealPanel />}
        {cur === 'mask' && <MaskPanel />}
      </div>
    </aside>
  )
}
