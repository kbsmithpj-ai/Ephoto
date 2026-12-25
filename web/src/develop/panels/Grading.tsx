import { useState } from 'react'
import { useDevelop } from '../../state/develop'
import { Segmented, Slider } from '../../ui/kit'
import { dev } from '../actions'
import { Wheel } from '../controls/Wheel'
import { cap, EditSection, HUE_TRACK, Param, Percent } from '../params'

const ZONES = ['shadows', 'midtones', 'highlights', 'global'] as const
type Zone = (typeof ZONES)[number]

function Zoned({ z, size, full }: { z: Zone; size: number; full?: boolean }) {
  const v = useDevelop((s) => s.edit.grade[z]), name = cap(z)
  const live = (p: object) => dev().update({ grade: { [z]: p } }, name, { commit: false }), done = (what: string) => () => dev().commit(`${name} ${what}`)
  return (
    <div className="dv-zone">
      {!full && <span className="dv-zname">{name}</span>}
      <Wheel label={name} value={v} size={size} onChange={live} onCommit={done('color')} />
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
      <Percent p="grade.blending" title="How far shadows, midtones and highlights overlap" />
      <Param p="grade.balance" title="Shift the split towards shadows or highlights" />
    </EditSection>
  )
}
