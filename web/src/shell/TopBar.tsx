import { useEffect, useState } from 'react'
import { CircleHelp, FolderPlus, Search, Settings2, Upload, X } from 'lucide-react'
import { useLibrary } from '../state/library'
import { Button, IconButton } from '../ui/kit'
import { openExport, openImport, openSettings, openShortcuts } from './dialogs'
import { Jobs } from './Jobs'
import { goDevelop, goGrid } from './nav'

function SearchBox() {
  const text = useLibrary((s) => s.filter.text), set = useLibrary((s) => s.setFilter)
  const [v, setV] = useState(text)
  useEffect(() => setV(text), [text])
  useEffect(() => { if (v === text) return; const t = setTimeout(() => set({ text: v }), 120); return () => clearTimeout(t) }, [v])
  return <div className="search"><Search size={14} /><input id="search" type="text" aria-label="Search photos" placeholder="Search names, keywords, lenses" value={v} spellCheck={false} onChange={(e) => setV(e.target.value)}
    onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') { set({ text: '' }); setV(''); e.currentTarget.blur() } else if (e.key === 'Enter') { set({ text: v }); e.currentTarget.blur() } }} />
    {v ? <button type="button" aria-label="Clear search" onClick={() => { setV(''); set({ text: '' }) }}><X size={13} /></button> : <kbd>/</kbd>}</div>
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
    <Button variant="ghost" icon={<FolderPlus size={15} />} title="Import photos" onClick={openImport}>Import</Button>
    <Button variant="ghost" icon={<Upload size={15} />} disabled={!n} title={n ? undefined : 'Select photos to export'} onClick={() => openExport()}>{n > 1 && !dev ? `Export ${n.toLocaleString()}` : 'Export'}</Button>
    <IconButton label="Keyboard shortcuts" keys="?" onClick={openShortcuts}><CircleHelp size={16} /></IconButton>
    <IconButton label="Settings" onClick={openSettings}><Settings2 size={16} /></IconButton>
  </header>
}
