import { useState } from 'react'
import { useDevelop } from '../../state/develop'
import { Segmented, Slider } from '../../ui/kit'
import { dev } from '../actions'
import { Wheel } from '../controls/Wheel'
import { EditSection, HUE_TRACK, Param, Percent } from '../params'

const NAME = { shadows: 'Shadows', midtones: 'Midtones', highlights: 'Highlights', global: 'Global' }
type Zone = keyof typeof NAME
const ZONES = Object.keys(NAME) as Zone[]

function Zoned({ z, size, full }: { z: Zone; size: number; full?: boolean }) {
  const v = useDevelop((s) => s.edit.grade[z])
  const live = (p: object) => dev().update({ grade: { [z]: p } }, NAME[z], { commit: false }), done = (what: string) => () => dev().commit(`${NAME[z]} ${what}`)
  return (
    <div className="dv-zone">
      {!full && <span className="dv-zname">{NAME[z]}</span>}
      <Wheel label={NAME[z]} value={v} size={size} onChange={live} onCommit={done('color')} />
      {full && <>
        <Slider label="Hue" value={v.hue} min={0} max={360} format={(x) => `${x}°`} track={HUE_TRACK} onChange={(hue) => live({ hue })} onCommit={done('hue')} />
        <Slider label="Saturation" value={v.sat} min={0} max={100} onChange={(sat) => live({ sat })} onCommit={done('saturation')} />
      </>}
      <Slider label="Luminance" value={v.lum} min={-100} max={100} onChange={(lum) => live({ lum })} onCommit={done('luminance')} />
    </div>
  )
}
export function Grading() {
  const [view, setView] = useState<'all' | Zone>('all')
  return (
    <EditSection id="grade" title="Color grading" keys={['grade']}>
      <Segmented<'all' | Zone> label="Range" value={view} onChange={setView} options={[{ value: 'all', label: 'All' }, { value: 'shadows', label: 'Shad', title: 'Shadows' }, { value: 'midtones', label: 'Mid', title: 'Midtones' }, { value: 'highlights', label: 'High', title: 'Highlights' }, { value: 'global', label: 'Global' }]} />
      {view === 'all' ? <div className="dv-wheels">{ZONES.map((z) => <Zoned key={z} z={z} size={104} />)}</div>
        : <div className="dv-wheel1"><Zoned z={view} size={184} full /></div>}
      <Percent p="grade.blending" label="Blending" title="How far shadows, midtones and highlights overlap" />
      <Param p="grade.balance" label="Balance" title="Shift the split towards shadows or highlights" />
    </EditSection>
  )
}
