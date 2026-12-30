import { useEffect } from 'react'
import { Bandage, Eraser, RefreshCw, ScanSearch, Stamp, Trash2, X } from 'lucide-react'
import { nPhotos } from '../../batch/run'
import { openBlemish } from '../../shell/dialogs'
import { useLibrary } from '../../state/library'
import { useDevelop } from '../../state/develop'
import { Button, Progress, Segmented, Slider, Toggle } from '../../ui/kit'
import { dev, ui } from '../actions'
import { Fraction, Row, SubHead } from '../params'
import { useUi, useUiOf } from '../ui'
import { longEdge } from '../view'
import { cancelFind, chosen, clearHeals, deleteHeal, eraseFound, findBlemishes, mapHeal, MODE_NAME, passes, rerollHeal } from './heal'

/** slider 1..100 <-> radius as a fraction of the long edge; finer steps at the small end */
const toR = (v: number) => 0.0008 + (v / 100) ** 2 * 0.15
const fromR = (r: number) => Math.round(Math.sqrt(Math.max(0, r - 0.0008) / 0.15) * 100)
const HINT = {
  heal: 'Click a blemish to remove it. Drag along scratches or stray hairs. Texture is borrowed from nearby and blended in.',
  clone: 'Click or drag to copy pixels exactly. Alt-click first to choose where to copy from.',
  fill: 'Brush over a wire, sign or person. The area is rebuilt from what surrounds it.',
}

export function HealPanel() {
  const { heal, pins, hideHeals, spotView, spotThreshold } = useUiOf('heal', 'pins', 'hideHeals', 'spotView', 'spotThreshold'), mode = heal.mode
  const active = useDevelop((s) => s.edit.heals.find((h) => h.id === s.activeHealId)), count = useDevelop((s) => s.edit.heals.length)
  // sliders edit the selected heal, or the brush when nothing is selected
  const size = active ? active.shape.r : heal.size, { feather, opacity } = active ?? heal
  const put = (k: 'size' | 'feather' | 'opacity', v: number) => {
    ui().patch('heal', { [k]: v })
    if (active) mapHeal(active.id, (h) => (k === 'size' ? { ...h, shape: { ...h.shape, r: v } as typeof h.shape } : { ...h, [k]: v }))
  }
  const done = (l: string) => () => { if (active) dev().commit(l) }
  return (
    <div className="dv-tool">
      <Finder />
      <SubHead right={active && <button type="button" className="dv-link" onClick={() => dev().set({ activeHealId: null })}>Deselect</button>}>{active ? `Selected: ${MODE_NAME[active.mode].toLowerCase()}` : 'Brush'}</SubHead>
      <Segmented label="Healing mode" value={active?.mode ?? mode} onChange={(m) => { ui().patch('heal', { mode: m }); if (active) mapHeal(active.id, (h) => ({ ...h, mode: m, source: m === 'fill' ? null : h.source }), `Change to ${MODE_NAME[m].toLowerCase()}`) }}
        options={{ heal: <><Bandage size={13} />Heal</>, clone: <><Stamp size={13} />Clone</>, fill: <><Eraser size={13} />Erase object</> }} />
      {!active && <p className="dv-hint">{HINT[mode]}</p>}
      <Slider label="Size" value={fromR(size)} min={1} max={100} defaultValue={28} title="[ and ], or the mouse wheel over the photo" format={(v) => `${Math.round(toR(v) * 2 * longEdge())} px`} onChange={(v) => put('size', toR(v))} onCommit={done('Heal size')} />
      <Fraction label="Feather" value={feather} defaultValue={35} onChange={(v) => put('feather', v)} onCommit={done('Heal feather')} />
      <Fraction label="Opacity" value={opacity} defaultValue={100} onChange={(v) => put('opacity', v)} onCommit={done('Heal opacity')} />
      {active && <div className="dv-btns">
        <Button size="sm" icon={<RefreshCw size={13} />} title="/" onClick={rerollHeal}>{active.mode === 'fill' ? 'Try another fill' : 'New source'}</Button>
        <Button size="sm" icon={<Trash2 size={13} />} title="Delete" onClick={deleteHeal}>Delete</Button>
      </div>}
      <SubHead right={count > 0 && <span className="num">{count}</span>}>Show</SubHead>
      <Toggle label="Photo without heals" checked={hideHeals} onChange={(v) => ui().set({ hideHeals: v })} disabled={!count} />
      <Toggle label="Pins (H)" checked={pins} onChange={(v) => ui().set({ pins: v })} />
      <Toggle label="Visualize spots (A)" checked={spotView} onChange={(v) => ui().set({ spotView: v })} />
      {spotView && <Fraction label="Threshold" value={spotThreshold} defaultValue={50} onChange={(v) => ui().set({ spotThreshold: v })} />}
      {count > 0 && <div className="dv-foot"><Button variant="ghost" size="sm" onClick={clearHeals}>Remove all heals</Button></div>}
    </div>
  )
}

function Finder() {
  const b = useUi((s) => s.blemish)
  const shown = b.spots?.some((s) => passes(s, b.sensitivity)), n = chosen().length
  useEffect(() => { if (b.region && !b.drawing && !b.spots && !b.busy && !b.error) void findBlemishes() }, [b.region])
  const group = useLibrary((s) => s.targets().length)
  const SCOPE = { skin: 'skin blemishes', dust: 'dust spots', all: 'spots' }[b.scope]
  return (
    <div className="dv-finder">
      <SubHead right={b.spots && <button type="button" className="dv-link" onClick={cancelFind}>Close</button>}>Find blemishes</SubHead>
      <Segmented label="What to look for" value={b.scope} onChange={(scope) => { const again = !!b.spots; cancelFind(); ui().patch('blemish', { scope }); if (again) void findBlemishes() }} options={{ skin: 'Skin', dust: 'Sensor dust', all: 'All' }} />
      {b.busy ? <div className="dv-busy"><Progress value={null} label="Searching" /><Row label={<>Looking for {SCOPE}…</>}><Button size="sm" onClick={cancelFind}>Stop</Button></Row></div>
        : b.spots ? <>
          <Slider label="Sensitivity" value={b.sensitivity} min={0} max={100} defaultValue={50} onChange={(sensitivity) => ui().patch('blemish', { sensitivity })} />
          <p className="dv-hint">{b.spots.length === 0 ? `No ${SCOPE} found${b.region ? ' in this area' : ''}. Click anything you still want gone.` : !shown ? 'Raise the sensitivity to see fainter spots.' : 'Click a circle to skip it. Move the slider to find more or fewer.'}</p>
          {b.spots.length > 0 && <Button variant="primary" disabled={!n} onClick={eraseFound}>{n ? `Erase ${n} ${n === 1 ? 'spot' : 'spots'}` : 'Erase spots'}</Button>}
        </> : <Button variant="primary" icon={<ScanSearch size={15} />} onClick={() => void findBlemishes()}>Find {SCOPE}</Button>}
      {group > 1 && !b.busy && <Button size="sm" onClick={() => openBlemish(undefined, { scope: b.scope, sensitivity: b.sensitivity })}>Do this on {nPhotos(group)}…</Button>}
      {b.error && <p className="dv-error">{b.error}</p>}
      <div className="dv-row">
        <Button size="sm" variant="ghost" className={b.drawing ? 'on' : ''} aria-pressed={b.drawing} onClick={() => ui().patch('blemish', { drawing: !b.drawing })}>{b.drawing ? 'Drag a box on the photo' : b.region ? 'Draw a new area' : 'Search only an area'}</Button>
        {b.region && !b.drawing && <Button size="sm" variant="ghost" icon={<X size={13} />} onClick={() => ui().patch('blemish', { region: null, spots: null })}>Whole photo</Button>}
      </div>
    </div>
  )
}
