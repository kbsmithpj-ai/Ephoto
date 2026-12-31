import { useMemo, useState } from 'react'
import { ChevronRight, Clock, Flag, FolderClosed, Images, Layers, Plus, SlidersHorizontal, WandSparkles, X } from 'lucide-react'
import { inSource, lib, members, useLib, useLibrary, type LibrarySource } from '../state/library'
import { EMPTY_FILTER, type Collection } from '../types/models'
import { IconButton, NameForm, Section, useMenu, useOpen } from '../ui/kit'
import { openExport, openBatch } from '../shell/dialogs'
import { DropZone } from '../shell/DropZone'
import { dragging, isPhotoDrag } from './dnd'
import { buildTree, type FolderNode } from './tree'
import { filterCount } from './FilterBar'
import * as act from './actions'

const CATALOG = [['all', 'All photos', Images], ['lastImport', 'Last import', Clock], ['picks', 'Picks', Flag], ['rejects', 'Rejects', X], ['edited', 'Edited', SlidersHorizontal]] as const
const same = (a: LibrarySource, b: LibrarySource) => JSON.stringify(a) === JSON.stringify(b)
const go = (s: LibrarySource) => { const l = lib(); l.setSource(s); l.setView('grid') }

function Item({ src, icon, name, count, depth = 0, children, ...rest }: { src: LibrarySource; icon: React.ReactNode; name: string; count: number; depth?: number; children?: React.ReactNode } & Omit<React.HTMLAttributes<HTMLDivElement>, 'children'>) {
  const on = useLibrary((s) => same(s.source, src))
  return <div {...rest} className={`src${on ? ' on' : ''} ${rest.className ?? ''}`} style={{ paddingLeft: 10 + depth * 14 }}>
    {children}<button type="button" aria-current={on || undefined} onClick={() => go(src)} title={src.kind === 'folder' ? src.path : undefined}>{icon}<span>{name}</span><em className="num">{count.toLocaleString()}</em></button></div>
}

function Folder({ n, depth }: { n: FolderNode; depth: number }) {
  const [open, toggle] = useOpen('ephoto.dir.' + n.path, depth < 1)
  return <>
    <Item src={{ kind: 'folder', path: n.path }} icon={<FolderClosed size={14} />} name={n.name} count={n.count} depth={depth}>
      {n.children.length ? <button type="button" className={`tw${open ? ' open' : ''}`} aria-label={`${open ? 'Close' : 'Open'} ${n.name}`} aria-expanded={open} onClick={toggle}><ChevronRight size={12} /></button> : <span className="tw" />}
    </Item>
    {open && n.children.map((c) => <Folder key={c.path} n={c} depth={depth + 1} />)}
  </>
}

function CollectionItem({ c, count, onRename }: { c: Collection; count: number; onRename(): void }) {
  const [over, setOver] = useState(false)
  const menu = useMenu()
  const ids = () => members(c, lib().photos).map((p) => p.id)
  const drop = c.kind === 'manual' ? {
    onDragOver: (e: React.DragEvent) => { if (isPhotoDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setOver(true) } }, onDragLeave: () => setOver(false),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); setOver(false); if (dragging) void act.addToCollection(c.id, dragging) },
  } : {}
  return <><Item src={{ kind: 'collection', id: c.id }} icon={c.kind === 'smart' ? <WandSparkles size={14} /> : <Layers size={14} />} name={c.name} count={count} className={over ? 'drop' : ''} {...drop}
    onContextMenu={(e) => menu.open(e, [
      { label: 'Apply recipe to all…', disabled: !count, onSelect: () => openBatch(ids()) }, { label: 'Export all…', disabled: !count, onSelect: () => openExport(ids()) }, 'sep',
      { label: 'Rename…', onSelect: onRename },
      ...(c.kind === 'smart' ? [{ label: 'Update from the current filter', disabled: !filterCount(lib().filter), onSelect: () => void act.saveCollection({ ...c, rules: lib().filter }) }] : []),
      { label: 'Delete collection', danger: true, onSelect: () => void act.deleteCollection(c.id) }])}><span className="tw" /></Item>{menu.node}</>
}

export function LeftPanel() {
  const { photos, collections, filter } = useLib('photos', 'collections', 'filter'), hasSel = useLibrary((s) => s.selection.size)
  const [naming, setNaming] = useState<{ kind: 'manual' | 'smart'; id?: string; name: string } | null>(null)
  const menu = useMenu()
  const counts = useMemo(() => CATALOG.map(([kind]) => inSource(photos, { kind }).length), [photos])
  const tree = useMemo(() => buildTree([...photos.values()].map((p) => p.folder)), [photos])
  const colCounts = useMemo(() => new Map(collections.map((c) => [c.id, members(c, photos).length])), [collections, photos])
  const create = async () => {
    const n = naming, name = n?.name.trim(); setNaming(null)
    if (!n || !name) return
    if (n.id) { const c = collections.find((x) => x.id === n.id)!; if (c.name !== name) await act.saveCollection({ ...c, name }); return }
    const s = lib()
    const c = await act.saveCollection(n.kind === 'smart' ? { name, kind: 'smart', rules: s.filter, photoIds: [] } : { name, kind: 'manual', rules: null, photoIds: s.selection.size ? s.targets() : [] })
    if (c && n.kind === 'smart') { s.setFilter(EMPTY_FILTER); s.setSource({ kind: 'collection', id: c.id }) }
  }
  const nameField = <NameForm label="Collection name" action={naming?.id ? 'Rename' : 'Create'} value={naming?.name ?? ''} onChange={(name) => setNaming((n) => n && { ...n, name })} onSave={() => void create()} onCancel={() => setNaming(null)} />
  const n = filterCount(filter)
  return <nav className="panel left" aria-label="Sources">
    <DropZone small />
    <Section id="lib.catalog" title="Catalog">
      {CATALOG.map(([kind, name, Icon], i) => <Item key={kind} src={{ kind }} icon={<Icon size={14} />} name={name} count={counts[i]} />)}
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
