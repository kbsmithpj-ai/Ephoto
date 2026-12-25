import { memo, useMemo, useState } from 'react'
import { ChevronRight, Plus, Search, Star, X } from 'lucide-react'
import { useStyles } from '../../batch/run'
import { applyPreset, PRESET_GROUPS } from '../../presets'
import { useDevelop } from '../../state/develop'
import type { EditParams, SectionKey } from '../../types/edits'
import { SECTIONS } from '../../types/edits'
import type { Preset } from '../../types/models'
import { Button, Checkbox, Dialog, IconButton, Slider, TextField, useMenu, type MenuItem } from '../../ui/kit'
import { toast } from '../../ui/toast'
import { openBatch } from '../../batch'
import { applyPresetNow, DEFAULTS, dev, same, setPresetAmount } from '../actions'
import { hoverPreview } from '../controls/hover'
import { EditThumb } from '../controls/Thumbs'
import { deletePreset, savePreset, toggleFavorite, useFavorites } from '../presetsStore'
import { useUi } from '../ui'

const OPEN = 'ephoto.presetGroups'
const readOpen = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(OPEN) ?? '{}') } catch { return {} } }

export function PresetsPanel() {
  const all = useStyles((s) => s.presets), favs = useFavorites()
  const favorites = useMemo(() => new Set(favs), [favs]), user = useMemo(() => all.filter((p) => !p.builtin), [all])
  const [q, setQ] = useState(''), [open, setOpen] = useState(readOpen), [saving, setSaving] = useState(false)
  const groups = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    const hit = (p: Preset) => words.every((w) => `${p.name} ${p.group} ${p.description ?? ''}`.toLowerCase().includes(w))
    const list = all.filter(hit)
    const names = [...new Set([...PRESET_GROUPS, ...all.filter((p) => p.builtin).map((p) => p.group)])]
    const out: [string, Preset[]][] = [['Favorites', list.filter((p) => favorites.has(p.id))], ['Saved by you', list.filter((p) => !p.builtin)], ...names.map((g): [string, Preset[]] => [g, list.filter((p) => p.builtin && p.group === g)])]
    return out.filter(([, l]) => l.length)
  }, [all, favorites, q])
  const isOpen = (g: string, i: number) => !!q || (open[g] ?? i < 2)
  const toggle = (g: string, i: number) => { const n = { ...open, [g]: !isOpen(g, i) }; setOpen(n); localStorage.setItem(OPEN, JSON.stringify(n)) }
  return <>
    <div className="dv-row dv-pad">
      <div className="dv-search"><Search size={13} /><input aria-label="Search presets" placeholder="Search presets" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') setQ('') }} />{q && <button type="button" aria-label="Clear search" onClick={() => setQ('')}><X size={12} /></button>}</div>
      <IconButton label="Save current settings as a preset" onClick={() => setSaving(true)}><Plus size={16} /></IconButton>
    </div>
    <AppliedAmount />
    <div className="dv-scroll" onPointerLeave={() => hoverPreview(null)}>
      {groups.map(([g, list], i) => <section key={g} className="dv-group">
        <button type="button" className={isOpen(g, i) ? 'dv-gh open' : 'dv-gh'} aria-expanded={isOpen(g, i)} onClick={() => toggle(g, i)}><ChevronRight size={12} />{g}<span className="num">{list.length}</span></button>
        {isOpen(g, i) && <div className="dv-grid">{list.map((p) => <PresetCard key={p.id} p={p} fav={favorites.has(p.id)} />)}</div>}
      </section>)}
      {!groups.length && <p className="dv-empty">{q ? `No presets match “${q}”.` : 'No presets yet. Use + to save the current settings as one.'}</p>}
    </div>
    {saving && <SavePreset groups={[...new Set(user.map((p) => p.group))]} onClose={() => setSaving(false)} />}
  </>
}

function AppliedAmount() {
  const a = useUi((s) => s.applied), live = useDevelop((s) => !!a && s.photoId === a.photoId && s.edit === a.result)
  if (!a || !live) return null
  return <div className="dv-applied"><Slider label={a.preset.name} value={a.amount} min={0} max={200} defaultValue={100} format={(v) => `${v}%`} onChange={(v) => setPresetAmount(v, false)} onCommit={(v) => setPresetAmount(v, true)} /></div>
}

const PresetCard = memo(function PresetCard({ p, fav }: { p: Preset; fav: boolean }) {
  const menu = useMenu()
  const on = useUi((s) => s.applied?.preset.id === p.id && s.applied.result === dev().edit)
  const make = (e: EditParams) => applyPreset(e, p, 100)
  const items: MenuItem[] = [
    { label: 'Apply', onSelect: () => applyPresetNow(p) }, { label: 'Apply at 50%', onSelect: () => applyPresetNow(p, 50) },
    { label: fav ? 'Remove from favorites' : 'Add to favorites', onSelect: () => toggleFavorite(p.id) },
    { label: 'Apply to selected photos…', onSelect: () => openBatch() },
    ...(!p.builtin ? ['sep' as const, { label: 'Update with current settings', onSelect: () => void updatePreset(p) }, { label: 'Delete preset', danger: true, onSelect: () => void deletePreset(p) }] : []),
  ]
  return (
    <div className={on ? 'dv-card on' : 'dv-card'} title={p.description} onPointerEnter={() => hoverPreview(make)} onContextMenu={(e) => menu.open(e, items)}>
      <button type="button" className="dv-cardb" onClick={() => { hoverPreview(null); applyPresetNow(p) }} onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) hoverPreview(make) }} onBlur={() => hoverPreview(null)}>
        <EditThumb id={`p:${p.id}`} make={make} /><span>{p.name}</span>
      </button>
      <button type="button" className={fav ? 'dv-star on' : 'dv-star'} aria-label={fav ? `Remove ${p.name} from favorites` : `Add ${p.name} to favorites`} onClick={() => toggleFavorite(p.id)}><Star size={13} fill={fav ? 'currentColor' : 'none'} /></button>
      {menu.node}
    </div>
  )
})

const pickSections = (e: EditParams, keys: SectionKey[]) => structuredClone(Object.fromEntries(keys.map((k) => [k, e[k]]))) as Preset['edit']
async function updatePreset(p: Preset) {
  const keys = Object.keys(p.edit).filter((k) => k !== 'v') as SectionKey[]
  try { await savePreset({ ...p, edit: pickSections(dev().edit, keys) }); toast.show(`Updated “${p.name}”`) } catch (e) { toast.error('Preset not saved', (e as Error).message) }
}

function SavePreset({ groups, onClose }: { groups: string[]; onClose(): void }) {
  const edit = dev().edit
  const [name, setName] = useState(''), [group, setGroup] = useState(groups[0] ?? 'My presets'), [busy, setBusy] = useState(false)
  const usable = SECTIONS.filter((s) => s.key !== 'heals' && s.key !== 'crop' && s.key !== 'orient')
  const changed = (k: SectionKey) => !same(edit[k], DEFAULTS[k])
  const [keys, setKeys] = useState<Set<SectionKey>>(new Set(usable.filter((s) => s.on && changed(s.key)).map((s) => s.key)))
  const save = async () => {
    setBusy(true)
    try { await savePreset({ name: name.trim(), group: group.trim() || 'My presets', builtin: false, edit: pickSections(edit, [...keys]) }); toast.success(`Saved “${name.trim()}”`); onClose() } catch (e) { toast.error('Preset not saved', (e as Error).message); setBusy(false) }
  }
  return (
    <Dialog title="Save preset" width={420} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!name.trim() || !keys.size || busy} onClick={() => void save()}>Save preset</Button></>}>
      <div className="dv-form">
        <TextField label="Name" value={name} onChange={setName} autoFocus placeholder="Warm portrait" />
        <TextField label="Group" value={group} onChange={setGroup} />
        <div className="dv-row"><span className="dv-lab">Settings to include</span><Button size="sm" variant="ghost" onClick={() => setKeys(new Set(usable.filter((s) => changed(s.key)).map((s) => s.key)))}>Changed only</Button><Button size="sm" variant="ghost" onClick={() => setKeys(new Set(usable.map((s) => s.key)))}>All</Button></div>
        <div className="dv-checks">{usable.map((s) => <Checkbox key={s.key} label={<>{s.label}{changed(s.key) && <b className="dv-dot" title="Changed on this photo" />}</>} checked={keys.has(s.key)} onChange={(v) => setKeys((k) => { const n = new Set(k); v ? n.add(s.key) : n.delete(s.key); return n })} />)}</div>
        {!keys.size && <p className="dv-hint">Choose at least one setting. A dot marks what you changed on this photo.</p>}
      </div>
    </Dialog>
  )
}
