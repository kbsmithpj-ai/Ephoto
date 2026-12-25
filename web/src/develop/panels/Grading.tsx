import { useState } from 'react'
import { useDevelop } from '../../state/develop'
import { Segmented, Slider } from '../../ui/kit'
import { dev } from '../actions'
import { Wheel } from '../controls/Wheel'
import { EditSection, Param } from '../params'

type Zone = 'shadows' | 'midtones' | 'highlights' | 'global'
const NAME: Record<Zone, string> = { shadows: 'Shadows', midtones: 'Midtones', highlights: 'Highlights', global: 'Global' }

function Zoned({ z, size, full }: { z: Zone; size: number; full?: boolean }) {
  const v = useDevelop((s) => s.edit.grade[z])
  const live = (p: object) => dev().update({ grade: { [z]: p } }, NAME[z], { commit: false })
  return (
    <div className="dv-zone">
      {!full && <span className="dv-zname">{NAME[z]}</span>}
      <Wheel label={NAME[z]} value={v} size={size} onChange={live} onCommit={() => dev().commit(`${NAME[z]} color`)} />
      {full && <>
        <Slider label="Hue" value={v.hue} min={0} max={360} format={(x) => `${x}°`} track="linear-gradient(90deg,#c44,#cc4,#4c4,#4cc,#44c,#c4c,#c44)" onChange={(hue) => live({ hue })} onCommit={() => dev().commit(`${NAME[z]} hue`)} />
        <Slider label="Saturation" value={v.sat} min={0} max={100} onChange={(sat) => live({ sat })} onCommit={() => dev().commit(`${NAME[z]} saturation`)} />
      </>}
      <Slider label="Luminance" value={v.lum} min={-100} max={100} onChange={(lum) => live({ lum })} onCommit={() => dev().commit(`${NAME[z]} luminance`)} />
    </div>
  )
}
export function Grading() {
  const [view, setView] = useState<'all' | Zone>('all')
  return (
    <EditSection id="grade" title="Color grading" keys={['grade']}>
      <Segmented<'all' | Zone> label="Range" value={view} onChange={setView} options={[{ value: 'all', label: 'All' }, { value: 'shadows', label: 'Shad' , title: 'Shadows' }, { value: 'midtones', label: 'Mid', title: 'Midtones' }, { value: 'highlights', label: 'High', title: 'Highlights' }, { value: 'global', label: 'Global' }]} />
      {view === 'all' ? <div className="dv-wheels">{(['shadows', 'midtones', 'highlights', 'global'] as Zone[]).map((z) => <Zoned key={z} z={z} size={104} />)}</div>
        : <div className="dv-wheel1"><Zoned z={view} size={184} full /></div>}
      <Param p="grade.blending" label="Blending" min={0} max={100} title="How far shadows, midtones and highlights overlap" />
      <Param p="grade.balance" label="Balance" title="Shift the split towards shadows or highlights" />
    </EditSection>
  )
}
