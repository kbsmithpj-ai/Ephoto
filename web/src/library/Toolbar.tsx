import { ArrowDownWideNarrow, ArrowUpNarrowWide, Columns2, Copy, FastForward, Filter, Grid3x3, Image, LayoutGrid, SwatchBook } from 'lucide-react'
import { useLibrary, type SortKey } from '../state/library'
import { useSession } from '../shell/session'
import { setPref, usePrefs } from '../shell/prefs'
import { openBatch, openSync } from '../shell/dialogs'
import { Button, IconButton, Select } from '../ui/kit'
import { filterCount } from './FilterBar'
import { FlagButtons, LabelDots, Stars } from './marks'
import { toggleAutoAdvance } from './actions'
import * as act from './actions'

const SORTS: { value: SortKey; label: string }[] = [{ value: 'takenAt', label: 'Date taken' }, { value: 'importedAt', label: 'Date added' }, { value: 'fileName', label: 'File name' }, { value: 'rating', label: 'Rating' }, { value: 'iso', label: 'ISO' }]

export function Toolbar() {
  const view = useLibrary((s) => s.view), setView = useLibrary((s) => s.setView), sort = useLibrary((s) => s.sort), setSort = useLibrary((s) => s.setSort), size = useLibrary((s) => s.thumbSize), setSize = useLibrary((s) => s.setThumbSize)
  const total = useLibrary((s) => s.visible.length), sel = useLibrary((s) => s.selection.size), active = useLibrary((s) => (s.activeId ? s.photos.get(s.activeId) : undefined)), filter = useLibrary((s) => s.filter)
  const auto = useSession((s) => !!s.settings.autoAdvance), grid = usePrefs((s) => s.grid), bar = usePrefs((s) => s.filterBar)
  const nf = filterCount(filter)
  return <div className="tbar" role="toolbar" aria-label="Library">
    <span className="grp">
      <IconButton label="Grid" keys="G" active={view === 'grid'} onClick={() => setView('grid')}><LayoutGrid size={16} /></IconButton>
      <IconButton label="Loupe" keys="E" active={view === 'loupe'} onClick={() => setView('loupe')}><Image size={16} /></IconButton>
      <IconButton label="Compare selected" keys="C" active={view === 'compare'} onClick={() => setView('compare')}><Columns2 size={16} /></IconButton>
    </span>
    {view === 'grid' ? <>
      <span className="grp">
        <Select label="Sort by" value={sort.key} onChange={(k) => setSort(k, sort.desc)} options={SORTS} />
        <IconButton label={sort.desc ? 'Descending. Switch to ascending' : 'Ascending. Switch to descending'} onClick={() => setSort(sort.key, !sort.desc)}>{sort.desc ? <ArrowDownWideNarrow size={16} /> : <ArrowUpNarrowWide size={16} />}</IconButton>
      </span>
      <span className="grp">
        <IconButton label={grid === 'justified' ? 'Switch to equal cells' : 'Switch to fitted rows'} onClick={() => setPref({ grid: grid === 'justified' ? 'uniform' : 'justified' })}><Grid3x3 size={15} /></IconButton>
        <input type="range" className="thumbsize" aria-label="Thumbnail size" title="Thumbnail size  (- and +)" min={100} max={460} step={4} value={size} onChange={(e) => setSize(+e.target.value)} />
      </span>
    </> : active && view === 'loupe' ? <span className="grp marks"><FlagButtons photo={active} tab={0} size={15} /><Stars photo={active} always size={15} /><LabelDots value={active.label ? [active.label] : []} onPick={(l) => act.label(l, [active.id])} /></span> : null}
    <IconButton label={auto ? 'Auto-advance is on' : 'Auto-advance after flagging or rating'} active={auto} onClick={toggleAutoAdvance}><FastForward size={15} /></IconButton>
    <IconButton label={bar ? 'Hide filter bar' : 'Show filter bar'} keys="\" active={nf > 0} onClick={() => setPref({ filterBar: !bar })}><Filter size={15} /></IconButton>
    <span className="sp" />
    <span className="count num" aria-live="polite">{sel > 0 ? `${sel.toLocaleString()} of ${total.toLocaleString()} selected` : `${total.toLocaleString()} ${total === 1 ? 'photo' : 'photos'}`}</span>
    {sel > 1 && <Button icon={<Copy size={14} />} title="Sync settings: copy the highlighted photo’s settings to the others" aria-label="Sync settings" onClick={() => openSync()}><span className="lbl">Sync settings</span></Button>}
    <Button variant={sel ? 'primary' : 'default'} disabled={!sel} icon={<SwatchBook size={15} />} title="Apply a batch edit recipe  (Shift+R)" onClick={() => openBatch()}>{sel > 1 ? `Apply recipe to ${sel.toLocaleString()}` : 'Apply recipe'}</Button>
  </div>
}
