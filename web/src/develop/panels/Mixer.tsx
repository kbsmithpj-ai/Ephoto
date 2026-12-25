import { useState } from 'react'
import { MousePointerClick } from 'lucide-react'
import { useDevelop } from '../../state/develop'
import type { HslChannel } from '../../types/edits'
import { HSL_CHANNELS } from '../../types/edits'
import { IconButton, Segmented } from '../../ui/kit'
import { ui } from '../actions'
import { EditSection, Param } from '../params'
import { useUi } from '../ui'

export const SWATCH: Record<HslChannel, string> = { red: '#d9463f', orange: '#dd8436', yellow: '#d6bd3c', green: '#5fa84d', aqua: '#46a9a4', blue: '#4778cf', purple: '#8159c9', magenta: '#c14fa1' }
const cap = (s: string) => s[0].toUpperCase() + s.slice(1)
const HUES: Record<HslChannel, [string, string]> = {
  red: ['#c14fa1', '#dd8436'], orange: ['#d9463f', '#d6bd3c'], yellow: ['#dd8436', '#7fb04a'], green: ['#b9b53f', '#46a9a4'],
  aqua: ['#5fa84d', '#4778cf'], blue: ['#46a9a4', '#8159c9'], purple: ['#4778cf', '#c14fa1'], magenta: ['#8159c9', '#d9463f'],
}
type Prop = 'hue' | 'sat' | 'lum'
const track = (prop: Prop, c: HslChannel) =>
  prop === 'hue' ? `linear-gradient(90deg,${HUES[c][0]},${SWATCH[c]},${HUES[c][1]})`
    : prop === 'sat' ? `linear-gradient(90deg,#7a7a7a,${SWATCH[c]})` : `linear-gradient(90deg,#1d1d1d,${SWATCH[c]},#eee)`
const PROP: Record<Prop, string> = { hue: 'Hue', sat: 'Saturation', lum: 'Luminance' }

export function Mixer() {
  const bw = useDevelop((s) => s.edit.bw.enabled)
  const [view, setView] = useState<Prop | 'color'>('color')
  const [ch, setCh] = useState<HslChannel>('orange')
  const targeted = useUi((s) => s.targeted), hover = useUi((s) => s.hoverChannel)
  const kind = bw ? 'bw' : view === 'color' ? 'sat' : view
  const on = targeted?.kind === kind
  const target = <IconButton label={bw ? 'Drag on the photo to change the gray under the pointer' : `Drag on the photo to change ${PROP[kind as Prop].toLowerCase()}`} active={on} onClick={() => ui().set({ targeted: on ? null : { kind } })}><MousePointerClick size={15} /></IconButton>
  return (
    <EditSection id="mixer" title={bw ? 'Black & white mix' : 'Color mixer'} keys={bw ? ['bw'] : ['hsl']}>
      {bw ? <>
        <div className="dv-row"><p className="dv-hint">How bright each color becomes in gray.</p>{target}</div>
        {HSL_CHANNELS.map((c) => <Param key={c} p={`bw.mix.${c}`} label={cap(c)} name={`${cap(c)} gray`} track={track('lum', c)} />)}
      </> : <>
        <div className="dv-row">
          <Segmented label="Mixer view" value={view} onChange={(v) => { setView(v); if (targeted && v !== 'color') ui().set({ targeted: { kind: v } }) }} options={[{ value: 'color', label: 'Color' }, { value: 'hue', label: 'Hue' }, { value: 'sat', label: 'Sat' }, { value: 'lum', label: 'Lum' }]} />
          {target}
        </div>
        {on && <p className="dv-hint">Drag up or down on the photo. {hover ? `Under the pointer: ${hover}.` : ''}</p>}
        {view === 'color' ? <>
          <div className="dv-swatches" role="radiogroup" aria-label="Color to adjust">
            {HSL_CHANNELS.map((c) => <Swatch key={c} c={c} on={ch === c} onClick={() => setCh(c)} />)}
          </div>
          {(['hue', 'sat', 'lum'] as Prop[]).map((p) => <Param key={p + ch} p={`hsl.${p}.${ch}`} label={PROP[p]} name={`${cap(ch)} ${PROP[p].toLowerCase()}`} track={track(p, ch)} />)}
        </> : HSL_CHANNELS.map((c) => <Param key={c} p={`hsl.${view}.${c}`} label={cap(c)} name={`${cap(c)} ${PROP[view].toLowerCase()}`} track={track(view, c)} />)}
      </>}
    </EditSection>
  )
}
function Swatch({ c, on, onClick }: { c: HslChannel; on: boolean; onClick(): void }) {
  const mod = useDevelop((s) => !!(s.edit.hsl.hue[c] || s.edit.hsl.sat[c] || s.edit.hsl.lum[c]))
  return <button type="button" role="radio" aria-checked={on} aria-label={cap(c)} title={cap(c)} className={on ? 'on' : ''} onClick={onClick}><i style={{ background: SWATCH[c] }} />{mod && <b />}</button>
}
