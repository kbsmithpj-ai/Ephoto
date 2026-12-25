import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ClipboardPaste, Copy, Plus, RotateCcw, X } from 'lucide-react'
import { useLibrary } from '../state/library'
import { useDevelop } from '../state/develop'
import type { Photo } from '../types/models'
import { SECTIONS } from '../types/edits'
import { Button, IconButton, Section, useMenu } from '../ui/kit'
import { openBatch, openRecipeFromPhoto } from '../shell/dialogs'
import { useSession } from '../shell/session'
import { applyPresetTo, copySettings, pasteToSelection, resetEdits, runRecipeJob, useStyles } from '../batch/run'
import { baseName, fmtDate, lookName } from './format'
import { presetMenu } from './photoMenu'
import { FlagButtons, LabelDots, Stars } from './marks'
import * as act from './actions'

/** the one value they share, or null when they differ */
function shared<T>(ps: Photo[], f: (p: Photo) => T): T | null { const a = f(ps[0]); return ps.every((p) => f(p) === a) ? a : null }

/** text that saves on blur / Enter; shows "Mixed" when the photos differ and leaves them alone unless you type */
function MetaText({ label, field, ps, multiline }: { label: string; field: 'title' | 'caption' | 'copyright'; ps: Photo[]; multiline?: boolean }) {
  const now = shared(ps, (p) => p[field]), key = ps.length > 50 ? ps.length + ps[0].id : ps.map((p) => p.id).join()
  const [text, setText] = useState(now ?? ''), [touched, setTouched] = useState(false)
  useEffect(() => { setText(now ?? ''); setTouched(false) }, [key, now])
  const save = () => { if (touched && text !== (now ?? '')) void act.setMeta({ [field]: text.trim() }, ps.map((p) => p.id), `${label.toLowerCase()} change`); setTouched(false) }
  const p = { value: text, 'aria-label': label, placeholder: now === null ? 'Mixed' : '', onChange: (e: any) => { setText(e.target.value); setTouched(true) }, onBlur: save,
    onKeyDown: (e: React.KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Escape') { setText(now ?? ''); setTouched(false); setTimeout(() => (e.target as HTMLElement).blur()) } else if (e.key === 'Enter' && (!multiline || e.metaKey || e.ctrlKey)) (e.target as HTMLElement).blur() } }
  return <label className="tf"><span>{label}</span>{multiline ? <textarea rows={2} {...p} /> : <input type="text" {...p} />}</label>
}

function Keywords({ ps }: { ps: Photo[] }) {
  const [text, setText] = useState('')
  const ids = ps.map((p) => p.id), all = useLibrary((s) => s.photos)
  const tags = useMemo(() => { const m = new Map<string, number>(); for (const p of ps) for (const k of p.keywords) m.set(k, (m.get(k) ?? 0) + 1); return [...m].sort((a, b) => a[0].localeCompare(b[0])) }, [ps])
  const known = useMemo(() => { const s = new Set<string>(); for (const p of all.values()) for (const k of p.keywords) s.add(k); return [...s].sort().slice(0, 500) }, [all])
  const add = () => { const k = text.split(',').map((s) => s.trim()).filter(Boolean); setText(''); if (k.length) void act.setMeta({ addKeywords: k }, ids, 'keywords') }
  return <div className="tf"><span>Keywords</span>
    {tags.length > 0 && <div className="tags">{tags.map(([k, n]) => <span key={k} className={n < ps.length ? 'part' : ''} title={n < ps.length ? `On ${n} of ${ps.length}` : undefined}>{k}<button type="button" aria-label={`Remove keyword ${k}`} onClick={() => void act.setMeta({ removeKeywords: [k] }, ids, 'keywords')}><X size={11} /></button></span>)}</div>}
    <input type="text" list="kw" aria-label="Add keywords" placeholder="Add, separated by commas" value={text} onChange={(e) => setText(e.target.value)} onBlur={add} onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') add(); if (e.key === 'Escape') { setText(''); (e.target as HTMLElement).blur() } }} />
    <datalist id="kw">{known.map((k) => <option key={k} value={k} />)}</datalist></div>
}

export function RightPanel() {
  const visible = useLibrary((s) => s.visible), selection = useLibrary((s) => s.selection), activeId = useLibrary((s) => s.activeId), photos = useLibrary((s) => s.photos)
  const { recipes, presets } = useStyles(), clip = useDevelop((s) => s.clipboard), def = useSession((s) => s.settings.defaultCopyright)
  const menu = useMenu()
  const ids = useMemo(() => (selection.size ? visible.filter((id) => selection.has(id)) : activeId ? [activeId] : []), [visible, selection, activeId])
  const ps = useMemo(() => ids.map((id) => photos.get(id)!).filter(Boolean), [ids, photos])
  if (!ps.length) return <aside className="panel right" aria-label="Photo details"><div className="empty small"><p>Select photos to see their details, add keywords, or apply a preset.</p></div></aside>
  const p = ps.find((x) => x.id === activeId) ?? ps[0], many = ps.length > 1
  const row = (label: string, v: string | number | null | undefined, tip?: string) => (v ? <div><dt>{label}</dt><dd title={tip ?? String(v)}>{v}</dd></div> : null)
  const sh = (f: (p: Photo) => string | number | null) => { const v = shared(ps, f); return v === null && many && ps.some((x) => f(x)) ? 'Mixed' : v }
  return <aside className="panel right" aria-label="Photo details">
    <header className="who"><b title={many ? undefined : p.path}>{many ? `${ps.length.toLocaleString()} photos selected` : p.fileName}</b>
      <div><FlagButtons photo={{ id: p.id, flag: shared(ps, (x) => x.flag) }} ids={ids} tab={0} /><Stars photo={{ id: p.id, rating: shared(ps, (x) => x.rating) ?? 0 }} ids={ids} always size={14} /><LabelDots value={many ? [shared(ps, (x) => x.label)] : [p.label]} onPick={(l) => act.label(l, ids)} /></div></header>
    <Section id="lib.quick" title="Quick develop">
      <div className="quick-r">{recipes.slice(0, 5).map((r) => <button type="button" key={r.id} title={r.description || undefined} onClick={() => void runRecipeJob(r, ids)}>{r.name}</button>)}<button type="button" className="all" onClick={() => openBatch(ids)}>All recipes…</button></div>
      <Button className="wide drop" onClick={(e) => menu.open(e, presetMenu(presets, (x) => void applyPresetTo(x, ids)))}><span>Apply a preset</span><ChevronDown size={14} /></Button>
      <div className="quick-i">
        <IconButton label={`Copy settings from ${p.fileName}`} onClick={() => void copySettings(p.id, SECTIONS.filter((x) => x.on).map((x) => x.key))}><Copy size={15} /></IconButton>
        <IconButton label={clip ? `Paste settings${clip.fromName ? ` from ${clip.fromName}` : ''}` : 'Paste settings (nothing copied yet)'} disabled={!clip} onClick={() => void pasteToSelection(ids)}><ClipboardPaste size={15} /></IconButton>
        <IconButton label="New recipe from this photo’s edit" disabled={!p.edited} onClick={() => openRecipeFromPhoto(p.id)}><Plus size={16} /></IconButton>
        <IconButton label={many ? 'Remove edits' : 'Remove edit'} disabled={!ps.some((x) => x.edited)} onClick={() => void resetEdits(ids)}><RotateCcw size={15} /></IconButton>
      </div>
    </Section>
    <Section id="lib.info" title="Details">
      <dl className="facts">
        {row('Taken', many ? sh((x) => fmtDate(x.takenAt, false)) : fmtDate(p.takenAt))}
        {row('Camera', sh((x) => x.camera))}{row('Lens', sh((x) => x.lens))}
        {!many && row('Exposure', [p.shutter && `${p.shutter} s`, p.aperture && `f/${p.aperture}`].filter(Boolean).join(' at '))}
        {row('ISO', sh((x) => x.iso))}{row('Focal length', sh((x) => (x.focal ? `${Math.round(x.focal * 10) / 10} mm` : null)))}
        {row('Film simulation', sh((x) => lookName(x.filmSimulation)))}
        {!many && row('Size', `${p.width} × ${p.height}  (${((p.width * p.height) / 1e6).toFixed(1)} MP)`)}
        {row('Type', sh((x) => x.ext.toUpperCase()))}
        {row('Folder', sh((x) => x.folder) === 'Mixed' ? 'Mixed' : baseName(p.folder), p.folder)}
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
