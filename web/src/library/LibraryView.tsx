import { useEffect, useState } from 'react'
import { FolderPlus, SearchX } from 'lucide-react'
import { useLib, useLibrary } from '../state/library'
import { EMPTY_FILTER } from '../types/models'
import { panels, usePrefs } from '../shell/prefs'
import { openImport } from '../shell/dialogs'
import { FirstRun } from '../shell/FirstRun'
import { Button } from '../ui/kit'
import { FilterBar, filterCount } from './FilterBar'
import { Grid } from './Grid'
import { LeftPanel } from './LeftPanel'
import { Loupe } from './Loupe'
import { FIT, useZoom } from './ZoomPane'
import { RightPanel } from './RightPanel'
import { Survey } from './Survey'
import { Toolbar } from './Toolbar'
import { useHud } from './actions'
import './library.css'

function Nothing() {
  const { filter, source, setFilter } = useLib('filter', 'source', 'setFilter')
  if (filterCount(filter)) return <div className="empty"><SearchX size={28} strokeWidth={1.4} /><p>No photos match this filter.</p><Button onClick={() => setFilter(EMPTY_FILTER)}>Clear filter</Button></div>
  const t = { all: 'No photos yet.', lastImport: 'Nothing imported yet.', picks: 'No picks yet. Press P on a photo to flag it.', rejects: 'No rejects. Press X on a photo to reject it.', edited: 'No edited photos yet. Press D on a photo to develop it.', folder: 'No photos in this folder any more.', collection: 'This collection is empty. Drag photos onto it from the grid.' }[source.kind]
  return <div className="empty"><p>{t}</p>{(source.kind === 'all' || source.kind === 'lastImport') && <Button variant="primary" icon={<FolderPlus size={15} />} onClick={openImport}>Import photos</Button>}</div>
}

function Hud() {
  const { text, n } = useHud(), [on, setOn] = useState(false)
  useEffect(() => { if (!n) return; setOn(true); const t = setTimeout(() => setOn(false), 700); return () => clearTimeout(t) }, [n])
  return on ? <div className="hud" key={n} aria-live="polite">{text}</div> : null
}

export default function LibraryView() {
  const view = useLibrary((s) => s.view), any = useLibrary((s) => s.photos.size > 0), none = useLibrary((s) => !s.visible.length)
  const filterBar = usePrefs((s) => s.filterBar), { left, right } = panels.use()
  useEffect(() => useZoom.setState(FIT), [view])
  if (!any) return <FirstRun />
  return <div className="lib">
    {left && <LeftPanel />}
    <main className="mid">
      {filterBar && <FilterBar />}
      <div className="stage">{none ? <Nothing /> : view === 'loupe' ? <Loupe /> : view === 'compare' ? <Survey /> : <Grid />}{view !== 'grid' && <Hud />}</div>
      <Toolbar />
    </main>
    {right && <RightPanel />}
  </div>
}
