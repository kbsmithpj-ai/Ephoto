import { useEffect, useState } from 'react'
import { CircleHelp, FolderPlus, Search, Settings2, Upload, X } from 'lucide-react'
import { useLib, useLibrary } from '../state/library'
import { Button, IconButton } from '../ui/kit'
import { openExport, openImport, openSettings, openShortcuts } from './dialogs'
import { Jobs } from './Jobs'
import { goDevelop, goGrid } from './nav'

function SearchBox() {
  const { filter: { text }, setFilter: set } = useLib('filter', 'setFilter')
  const [v, setV] = useState(text)
  useEffect(() => setV(text), [text])
  useEffect(() => { if (v === text) return; const t = setTimeout(() => set({ text: v }), 120); return () => clearTimeout(t) }, [v])
  const clear = () => { setV(''); set({ text: '' }) }
  return <div className="search"><Search size={14} /><input id="search" type="text" aria-label="Search photos" placeholder="Search names, keywords, lenses" value={v} spellCheck={false} onChange={(e) => setV(e.target.value)}
    onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') { clear(); e.currentTarget.blur() } else if (e.key === 'Enter') { set({ text: v }); e.currentTarget.blur() } }} />
    {v ? <button type="button" aria-label="Clear search" onClick={clear}><X size={13} /></button> : <kbd>/</kbd>}</div>
}

export function TopBar() {
  const view = useLibrary((s) => s.view), n = useLibrary((s) => (s.selection.size || (s.activeId ? 1 : 0))), any = useLibrary((s) => s.photos.size > 0)
  const dev = view === 'develop'
  return <header className="top">
    <img src="/icon.svg" alt="Ephoto" width={22} height={22} />
    <div className="tabs" role="tablist" aria-label="Workspace">
      <button type="button" role="tab" aria-selected={!dev} title="Library  (G)" onClick={goGrid}>Library</button>
      <button type="button" role="tab" aria-selected={dev} title="Develop  (D)" disabled={!any} onClick={goDevelop}>Develop</button>
    </div>
    <div className="top-mid">{!dev && any && <SearchBox />}</div>
    <Jobs />
    <Button variant="ghost" icon={<FolderPlus size={15} />} title="Import photos, or drop them anywhere on this window" onClick={openImport}><span className="lbl">Import</span></Button>
    <Button variant="ghost" icon={<Upload size={15} />} disabled={!n} title={n ? 'Export photos' : 'Select photos to export'} onClick={() => openExport()}><span className="lbl">{n > 1 && !dev ? `Export ${n.toLocaleString()}` : 'Export'}</span></Button>
    <IconButton label="Keyboard shortcuts" keys="?" onClick={openShortcuts}><CircleHelp size={16} /></IconButton>
    <IconButton label="Settings" onClick={openSettings}><Settings2 size={16} /></IconButton>
  </header>
}
