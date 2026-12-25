import { useMemo, useState } from 'react'
import { ChevronRight, Clock, Flag, FolderClosed, Images, Layers, Plus, SlidersHorizontal, WandSparkles, X } from 'lucide-react'
import { useLibrary, type LibrarySource, matches } from '../state/library'
import { EMPTY_FILTER, type Collection } from '../types/models'
import { Button, IconButton, Section, TextField, useMenu } from '../ui/kit'
import { openExport, openBatch } from '../shell/dialogs'
import { dragging, isPhotoDrag } from './dnd'
import { buildTree, type FolderNode } from './tree'
import { filterCount } from './FilterBar'
import * as act from './actions'

const same = (a: LibrarySource, b: LibrarySource) => a.kind === b.kind && (a as any).path === (b as any).path && (a as any).id === (b as any).id
const go = (s: LibrarySource) => { const l = useLibrary.getState(); l.setSource(s); if (l.view === 'compare' || l.view === 'loupe') l.setView('grid') }

function Item({ src, icon, name, count, depth = 0, children, ...rest }: { src: LibrarySource; icon: React.ReactNode; name: string; count: number; depth?: number; children?: React.ReactNode } & Omit<React.HTMLAttributes<HTMLDivElement>, 'children'>) {
  const on = useLibrary((s) => same(s.source, src))
  return <div {...rest} className={`src${on ? ' on' : ''} ${rest.className ?? ''}`} style={{ paddingLeft: 10 + depth * 14 }}>
    {children}<button type="button" aria-current={on || undefined} onClick={() => go(src)} title={src.kind === 'folder' ? src.path : undefined}>{icon}<span>{name}</span><em className="num">{count.toLocaleString()}</em></button></div>
}

function Folder({ n, depth }: { n: FolderNode; depth: number }) {
  const k = 'ephoto.dir.' + n.path
  const [open, setOpen] = useState(() => { const v = localStorage.getItem(k); return v === null ? depth < 1 : v === '1' })
  return <>
    <Item src={{ kind: 'folder', path: n.path }} icon={<FolderClosed size={14} />} name={n.name} count={n.count} depth={depth}>
      {n.children.length ? <button type="button" className={`tw${open ? ' open' : ''}`} aria-label={`${open ? 'Close' : 'Open'} ${n.name}`} aria-expanded={open} onClick={() => { localStorage.setItem(k, open ? '0' : '1'); setOpen(!open) }}><ChevronRight size={12} /></button> : <span className="tw" />}
    </Item>
    {open && n.children.map((c) => <Folder key={c.path} n={c} depth={depth + 1} />)}
  </>
}

function CollectionItem({ c, count, onRename }: { c: Collection; count: number; onRename(): void }) {
  const [over, setOver] = useState(false)
  const menu = useMenu()
  const ids = () => { const p = useLibrary.getState().photos; return c.kind === 'smart' && c.rules ? [...p.values()].filter((x) => matches(x, c.rules!)).map((x) => x.id) : c.photoIds.filter((i) => p.has(i)) }
  const drop = c.kind === 'manual' ? {
    onDragOver: (e: React.DragEvent) => { if (isPhotoDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setOver(true) } }, onDragLeave: () => setOver(false),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); setOver(false); if (dragging) void act.addToCollection(c.id, dragging) },
  } : {}
  return <><Item src={{ kind: 'collection', id: c.id }} icon={c.kind === 'smart' ? <WandSparkles size={14} /> : <Layers size={14} />} name={c.name} count={count} className={over ? 'drop' : ''} {...drop}
    onContextMenu={(e) => menu.open(e, [
      { label: 'Apply recipe to all…', disabled: !count, onSelect: () => openBatch(ids()) }, { label: 'Export all…', disabled: !count, onSelect: () => openExport(ids()) }, 'sep',
      { label: 'Rename…', onSelect: onRename },
      ...(c.kind === 'smart' ? [{ label: 'Update from the current filter', disabled: !filterCount(useLibrary.getState().filter), onSelect: () => void act.saveCollection({ ...c, rules: useLibrary.getState().filter }) }] : []),
      { label: 'Delete collection', danger: true, onSelect: () => void act.deleteCollection(c.id) }])}><span className="tw" /></Item>{menu.node}</>
}

export function LeftPanel() {
  const photos = useLibrary((s) => s.photos), collections = useLibrary((s) => s.collections), hasSel = useLibrary((s) => s.selection.size), filter = useLibrary((s) => s.filter)
  const [naming, setNaming] = useState<{ kind: 'manual' | 'smart'; id?: string; name: string } | null>(null)
  const menu = useMenu()
  const counts = useMemo(() => {
    let picks = 0, rejects = 0, edited = 0, lastAt = '', lastId = ''
    for (const p of photos.values()) { if (p.flag === 'pick') picks++; else if (p.flag === 'reject') rejects++; if (p.edited) edited++; if (p.importedAt > lastAt) { lastAt = p.importedAt; lastId = p.importId } }
    let last = 0; for (const p of photos.values()) if (p.importId === lastId) last++
    return { all: photos.size, picks, rejects, edited, last }
  }, [photos])
  const folderSig = useMemo(() => { const f: string[] = []; for (const p of photos.values()) f.push(p.folder); return f }, [photos])
  const tree = useMemo(() => buildTree(folderSig), [folderSig])
  const colCounts = useMemo(() => new Map(collections.map((c) => { let n = 0; if (c.kind === 'smart' && c.rules) { for (const p of photos.values()) if (matches(p, c.rules)) n++ } else for (const id of c.photoIds) if (photos.has(id)) n++; return [c.id, n] })), [collections, photos])
  const create = async () => {
    const n = naming, name = n?.name.trim(); setNaming(null)
    if (!n || !name) return
    if (n.id) { const c = collections.find((x) => x.id === n.id)!; if (c.name !== name) await act.saveCollection({ ...c, name }); return }
    const s = useLibrary.getState()
    const c = await act.saveCollection(n.kind === 'smart' ? { name, kind: 'smart', rules: s.filter, photoIds: [] } : { name, kind: 'manual', rules: null, photoIds: s.selection.size ? s.targets() : [] })
    if (c && n.kind === 'smart') { s.setFilter(EMPTY_FILTER); s.setSource({ kind: 'collection', id: c.id }) }
  }
  const nameField = <form className="col-new" onSubmit={(e) => { e.preventDefault(); void create() }} onKeyDownCapture={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setNaming(null) } else if (e.key === 'Enter') { e.preventDefault(); void create() } }}>
    <TextField label="Collection name" hideLabel autoFocus placeholder="Collection name" value={naming?.name ?? ''} onChange={(name) => setNaming((n) => n && { ...n, name })} />
    <Button size="sm" type="submit" disabled={!naming?.name.trim()}>{naming?.id ? 'Rename' : 'Create'}</Button><IconButton label="Cancel" onClick={() => setNaming(null)}><X size={14} /></IconButton></form>
  const n = filterCount(filter)
  return <nav className="panel left" aria-label="Sources">
    <Section id="lib.catalog" title="Catalog">
      <Item src={{ kind: 'all' }} icon={<Images size={14} />} name="All photos" count={counts.all} />
      <Item src={{ kind: 'lastImport' }} icon={<Clock size={14} />} name="Last import" count={counts.last} />
      <Item src={{ kind: 'picks' }} icon={<Flag size={14} />} name="Picks" count={counts.picks} />
      <Item src={{ kind: 'rejects' }} icon={<X size={14} />} name="Rejects" count={counts.rejects} />
      <Item src={{ kind: 'edited' }} icon={<SlidersHorizontal size={14} />} name="Edited" count={counts.edited} />
    </Section>
    <Section id="lib.folders" title="Folders">
      {tree.length ? tree.map((t) => <Folder key={t.path} n={t} depth={0} />) : <p className="hint">Folders appear here once you add photos.</p>}
    </Section>
    <Section id="lib.collections" title="Collections" actions={<IconButton label="New collection" onClick={(e) => menu.open(e, [
      { label: hasSel ? `Collection from ${hasSel} selected` : 'Collection', onSelect: () => setNaming({ kind: 'manual', name: '' }) },
      { label: n ? 'Smart collection from this filter' : 'Smart collection (set a filter first)', disabled: !n, onSelect: () => setNaming({ kind: 'smart', name: '' }) }])}><Plus size={15} /></IconButton>}>
      {naming && !naming.id && nameField}
      {[...collections].sort((a, b) => a.name.localeCompare(b.name)).map((c) => naming?.id === c.id ? <div key={c.id}>{nameField}</div> : <CollectionItem key={c.id} c={c} count={colCounts.get(c.id) ?? 0} onRename={() => setNaming({ kind: c.kind, id: c.id, name: c.name })} />)}
      {!collections.length && !naming && <p className="hint">Group photos from any folder. Drag photos onto a collection to add them.</p>}
    </Section>
    {menu.node}
  </nav>
}
