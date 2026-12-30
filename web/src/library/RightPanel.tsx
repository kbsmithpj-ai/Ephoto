import { useEffect, useMemo, useState } from 'react'
import { Bandage, ChevronDown, ClipboardPaste, Copy, Plus, RotateCcw, X } from 'lucide-react'
import { lib, useLib, useLibrary } from '../state/library'
import { useDevelop } from '../state/develop'
import type { Photo } from '../types/models'
import { Button, IconButton, Section, TextField, useMenu } from '../ui/kit'
import { openBatch, openBlemish, openRecipeFromPhoto } from '../shell/dialogs'
import { useSession } from '../shell/session'
import { applyPresetTo, copySettings, pasteToSelection, resetEdits, runRecipeJob, useStyles } from '../batch/run'
import { baseName, fmtDate, lookName, speed, tally, words } from './format'
import { presetMenu } from './photoMenu'
import { Marks } from './marks'
import * as act from './actions'

/** the one value they share, or null when they differ */
function shared<T>(ps: Photo[], f: (p: Photo) => T): T | null { const a = f(ps[0]); return ps.every((p) => f(p) === a) ? a : null }

/** text that saves on blur / Enter; shows "Mixed" when the photos differ and leaves them alone unless you type */
function MetaText({ label, field, ps, multiline }: { label: string; field: 'title' | 'caption' | 'copyright'; ps: Photo[]; multiline?: boolean }) {
  const now = shared(ps, (p) => p[field]), key = ps.length > 50 ? ps.length + ps[0].id : ps.map((p) => p.id).join()
  const [text, setText] = useState(now ?? ''), [touched, setTouched] = useState(false)
  const undo = () => { setText(now ?? ''); setTouched(false) }
  useEffect(undo, [key, now])
  const save = () => { if (touched && text !== (now ?? '')) void act.setMeta({ [field]: text.trim() }, ps.map((p) => p.id), `${label.toLowerCase()} change`); setTouched(false) }
  return <TextField label={label} multiline={multiline} placeholder={now === null ? 'Mixed' : ''} value={text} onChange={(v) => { setText(v); setTouched(true) }} onCommit={save} onEscape={undo} />
}

function Keywords({ ps }: { ps: Photo[] }) {
  const [text, setText] = useState('')
  const ids = ps.map((p) => p.id), all = useLibrary((s) => s.photos)
  const tags = useMemo(() => [...tally(ps.flatMap((p) => p.keywords))].sort((a, b) => a[0].localeCompare(b[0])), [ps])
  const known = useMemo(() => [...new Set([...all.values()].flatMap((p) => p.keywords))].sort().slice(0, 500), [all])
  const add = () => { const k = words(text); setText(''); if (k.length) void act.setMeta({ addKeywords: k }, ids, 'keywords') }
  return <div className="tf"><span>Keywords</span>
    {tags.length > 0 && <div className="tags">{tags.map(([k, n]) => <span key={k} className={n < ps.length ? 'part' : ''} title={n < ps.length ? `On ${n} of ${ps.length}` : undefined}>{k}<button type="button" aria-label={`Remove keyword ${k}`} onClick={() => void act.setMeta({ removeKeywords: [k] }, ids, 'keywords')}><X size={11} /></button></span>)}</div>}
    {/* leaving the field adds what is in it, so Escape empties it first */}
    <input type="text" list="kw" aria-label="Add keywords" placeholder="Add, separated by commas" value={text} onChange={(e) => setText(e.target.value)} onBlur={add} onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') add(); if (e.key === 'Escape') { setText(''); setTimeout(() => (e.target as HTMLElement).blur()) } }} />
    <datalist id="kw">{known.map((k) => <option key={k} value={k} />)}</datalist></div>
}

export function RightPanel() {
  const { visible, selection, activeId, photos } = useLib('visible', 'selection', 'activeId', 'photos')
  const { recipes, presets } = useStyles(), clip = useDevelop((s) => s.clipboard), def = useSession((s) => s.settings.defaultCopyright)
  const menu = useMenu()
  const ids = useMemo(() => lib().targets(), [visible, selection, activeId])
  const ps = useMemo(() => ids.flatMap((id) => photos.get(id) ?? []), [ids, photos])
  if (!ps.length) return <aside className="panel right" aria-label="Photo details"><div className="empty small"><p>Select photos to see their details, add keywords, or apply a preset.</p></div></aside>
  const p = ps.find((x) => x.id === activeId) ?? ps[0], many = ps.length > 1
  const row = (label: string, v: string | number | null | undefined, tip?: string) => (v ? <div><dt>{label}</dt><dd title={tip ?? String(v)}>{v}</dd></div> : null)
  const sh = (f: (p: Photo) => string | number | null) => { const v = shared(ps, f); return v === null && many && ps.some((x) => f(x)) ? 'Mixed' : v }
  return <aside className="panel right" aria-label="Photo details">
    <header className="who"><b title={many ? undefined : p.path}>{many ? `${ps.length.toLocaleString()} photos selected` : p.fileName}</b>
      <div><Marks photo={{ id: p.id, flag: shared(ps, (x) => x.flag), rating: shared(ps, (x) => x.rating) ?? 0, label: shared(ps, (x) => x.label) }} ids={ids} size={14} /></div></header>
    <Section id="lib.quick" title="Quick develop">
      <div className="quick-r">{recipes.slice(0, 5).map((r) => <button type="button" key={r.id} title={r.description || undefined} onClick={() => void runRecipeJob(r, ids)}>{r.name}</button>)}<button type="button" className="all" onClick={() => openBatch(ids)}>All recipes…</button></div>
      <Button className="drop" onClick={(e) => menu.open(e, presetMenu(presets, (x) => void applyPresetTo(x, ids)))}><span>Apply a preset</span><ChevronDown size={14} /></Button>
      <Button className="drop" onClick={() => openBlemish(ids)}><span>Remove blemishes…</span><Bandage size={14} /></Button>
      <div className="quick-i">
        <IconButton label={`Copy settings from ${p.fileName}`} onClick={() => void copySettings(p.id)}><Copy size={15} /></IconButton>
        <IconButton label={clip ? `Paste settings${clip.fromName ? ` from ${clip.fromName}` : ''}` : 'Paste settings (nothing copied yet)'} disabled={!clip} onClick={() => void pasteToSelection(ids)}><ClipboardPaste size={15} /></IconButton>
        <IconButton label="New recipe from this photo’s edit" disabled={!p.edited} onClick={() => openRecipeFromPhoto(p.id)}><Plus size={16} /></IconButton>
        <IconButton label={many ? 'Remove edits' : 'Remove edit'} disabled={!ps.some((x) => x.edited)} onClick={() => void resetEdits(ids)}><RotateCcw size={15} /></IconButton>
      </div>
    </Section>
    <Section id="lib.info" title="Details">
      <dl className="facts">
        {row('Taken', sh((x) => fmtDate(x.takenAt, !many)))}
        {row('Camera', sh((x) => x.camera))}{row('Lens', sh((x) => x.lens))}
        {!many && row('Exposure', speed(p).filter(Boolean).join(' at '))}
        {row('ISO', sh((x) => x.iso))}{row('Focal length', sh((x) => (x.focal ? `${Math.round(x.focal * 10) / 10} mm` : null)))}
        {row('Film simulation', sh((x) => lookName(x.filmSimulation)))}
        {!many && row('Size', `${p.width} × ${p.height}  (${((p.width * p.height) / 1e6).toFixed(1)} MP)`)}
        {row('Type', sh((x) => x.ext.toUpperCase()))}
        {row('Folder', baseName(String(sh((x) => x.folder))), p.folder)}
      </dl>
      {!many && p.missing && <p className="hint warn">The original isn’t where Ephoto last saw it. Reconnect the drive it was on, or right-click the photo and choose Find original file.</p>}
    </Section>
    <Section id="lib.meta" title="Title and keywords">
      <div className="stack"><MetaText label="Title" field="title" ps={ps} /><MetaText label="Caption" field="caption" ps={ps} multiline /><Keywords ps={ps} />
        <div><MetaText label="Copyright" field="copyright" ps={ps} />{def && ps.some((x) => x.copyright !== def) && <button type="button" className="linkish" onClick={() => void act.setMeta({ copyright: def }, ids, 'copyright')}>Use {def}</button>}</div></div>
    </Section>
    {menu.node}
  </aside>
}
