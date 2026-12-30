import { ArrowDownWideNarrow, ArrowUpNarrowWide, Bandage, Columns2, FastForward, Filter, Grid3x3, Image, LayoutGrid, Layers, PanelLeft, PanelRight, SwatchBook } from 'lucide-react'
import { useLib, useLibrary } from '../state/library'
import { useSession } from '../shell/session'
import { panels, setPref, usePrefs } from '../shell/prefs'
import { useRoom } from '../shell/panels'
import { openApply, openBatch, openBlemish } from '../shell/dialogs'
import { Button, IconButton, Select } from '../ui/kit'
import { filterCount } from './FilterBar'
import { Marks } from './marks'
import { mod } from './photoMenu'
import { nPhotos } from '../batch/run'
import * as act from './actions'

const SORTS = { takenAt: 'Date taken', importedAt: 'Date added', fileName: 'File name', rating: 'Rating', iso: 'ISO' }
const VIEWS = [['grid', 'Grid', 'G', LayoutGrid], ['loupe', 'Loupe', 'E', Image], ['compare', 'Compare selected', 'C', Columns2]] as const

export function Toolbar() {
  const { view, setView, sort, setSort, thumbSize, setThumbSize, filter } = useLib('view', 'setView', 'sort', 'setSort', 'thumbSize', 'setThumbSize', 'filter')
  const total = useLibrary((s) => s.visible.length), sel = useLibrary((s) => s.selection.size), active = useLibrary((s) => s.photos.get(s.activeId!))
  const auto = useSession((s) => !!s.settings.autoAdvance), grid = usePrefs((s) => s.grid), bar = usePrefs((s) => s.filterBar)
  const nf = filterCount(filter), tight = useRoom() !== 'both', { left, right } = panels.use()
  return <div className="tbar" role="toolbar" aria-label="Library">
    {tight && <IconButton label={left ? 'Hide folders and collections' : 'Show folders and collections'} active={left} onClick={() => panels.toggle('left')}><PanelLeft size={16} /></IconButton>}
    <span className="grp">
      {VIEWS.map(([v, label, keys, Icon]) => <IconButton key={v} label={label} keys={keys} active={view === v} onClick={() => setView(v)}><Icon size={16} /></IconButton>)}
    </span>
    {view === 'grid' ? <>
      <span className="grp">
        <Select label="Sort by" value={sort.key} onChange={(k) => setSort(k, sort.desc)} options={SORTS} />
        <IconButton label={sort.desc ? 'Descending. Switch to ascending' : 'Ascending. Switch to descending'} onClick={() => setSort(sort.key, !sort.desc)}>{sort.desc ? <ArrowDownWideNarrow size={16} /> : <ArrowUpNarrowWide size={16} />}</IconButton>
      </span>
      <span className="grp">
        <IconButton label={grid === 'justified' ? 'Switch to equal cells' : 'Switch to fitted rows'} onClick={() => setPref({ grid: grid === 'justified' ? 'uniform' : 'justified' })}><Grid3x3 size={15} /></IconButton>
        <input type="range" className="thumbsize" aria-label="Thumbnail size" title="Thumbnail size  (- and +)" min={100} max={460} step={4} value={thumbSize} onChange={(e) => setThumbSize(+e.target.value)} />
      </span>
    </> : active && view === 'loupe' ? <span className="grp marks"><Marks photo={active} size={15} /></span> : null}
    <IconButton label={auto ? 'Auto-advance is on' : 'Auto-advance after flagging or rating'} active={auto} onClick={act.toggleAutoAdvance}><FastForward size={15} /></IconButton>
    <IconButton label={bar ? 'Hide filter bar' : 'Show filter bar'} keys="\" active={nf > 0} onClick={() => setPref({ filterBar: !bar })}><Filter size={15} /></IconButton>
    <span className="sp" />
    <span className="count num" aria-live="polite">{sel > 0 ? `${sel.toLocaleString()} of ${total.toLocaleString()} selected` : nPhotos(total)}</span>
    {(sel > 1 || active?.edited) && <Button icon={<Layers size={14} />} title={`Give one photo’s edit to many others, fitted to each  (${mod}⇧S)`} aria-label="Apply edit to others" onClick={() => openApply()}><span className="lbl">Apply edit to others</span></Button>}
    {sel > 0 && <Button className="blemish" icon={<Bandage size={14} />} title="Remove blemishes from the selected photos  (Q)" aria-label="Remove blemishes" onClick={() => openBlemish()}><span className="lbl3">Remove blemishes</span></Button>}
    <Button variant={sel ? 'primary' : 'default'} disabled={!sel} icon={<SwatchBook size={15} />} title="Apply a batch edit recipe  (Shift+R)" onClick={() => openBatch()}><span className="lbl2">{sel > 1 ? `Apply recipe to ${sel.toLocaleString()}` : 'Apply recipe'}</span></Button>
    {tight && <IconButton label={right ? 'Hide quick develop and details' : 'Show quick develop and details'} active={right} onClick={() => panels.toggle('right')}><PanelRight size={16} /></IconButton>}
  </div>
}
