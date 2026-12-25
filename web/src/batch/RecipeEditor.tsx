import { useState } from 'react'
import { ArrowDown, ArrowUp, GripVertical, Plus, X } from 'lucide-react'

import { ExportForm } from '../shell/ExportForm'
import { FolderBrowser } from '../shell/FolderBrowser'
import { BUILTIN_EXPORTS } from '../shell/exportRun'
import { useLibrary } from '../state/library'
import { LabelDots } from '../library/marks'
import { defaultEdit, SECTIONS, type EditParams, type SectionKey } from '../types/edits'
import type { FsListing, RecipeStep } from '../types/models'
import { Button, Checkbox, IconButton, Segmented, Select, Slider, TextField } from '../ui/kit'
import { toast } from '../ui/toast'
import type { Draft } from './BatchDialog'
import { PreviewStrip } from './PreviewStrip'
import { currentEdit, nameOf, stepText, useStyles } from './run'

type Step<T extends RecipeStep['type']> = Extract<RecipeStep, { type: T }>
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export const changedSections = (e: EditParams): SectionKey[] => { const d = defaultEdit(); return SECTIONS.map((s) => s.key).filter((k) => !same(e[k], d[k])) }
const pickSections = (e: EditParams, keys: SectionKey[]) => Object.fromEntries(keys.map((k) => [k, structuredClone(e[k])]))

/** a settings step holding what was changed on a photo; things specific to that frame (crop, healing, masks) start unticked */
export function stepsFromPhoto(e: EditParams, id: string): RecipeStep[] {
  const changed = changedSections(e)
  if (!changed.length) { toast.show('That photo has no edits yet', 'Edit it in Develop first, or add steps here.'); return [] }
  const on = changed.filter((k) => SECTIONS.find((s) => s.key === k)!.on)
  const p = useLibrary.getState().photos.get(id)
  return [{ type: 'settings', edit: pickSections(e, changed), sections: on.length ? on : changed, ...(p && { size: { width: p.width, height: p.height } }) }]
}

const ADD: { type: RecipeStep['type']; label: string; make(): RecipeStep }[] = [
  { type: 'preset', label: 'Preset', make: () => ({ type: 'preset', presetId: useStyles.getState().presets[0]?.id ?? '', amount: 100 }) },
  { type: 'autoTone', label: 'Auto tone', make: () => ({ type: 'autoTone', strength: 70 }) },
  { type: 'autoWb', label: 'Auto white balance', make: () => ({ type: 'autoWb' }) },
  { type: 'matchExposure', label: 'Match brightness', make: () => ({ type: 'matchExposure' }) },
  { type: 'autoStraighten', label: 'Straighten', make: () => ({ type: 'autoStraighten' }) },
  { type: 'blemish', label: 'Remove blemishes', make: () => ({ type: 'blemish', scope: 'skin', sensitivity: 50 }) },
  { type: 'crop', label: 'Crop', make: () => ({ type: 'crop', aspect: 1.5 }) },
  { type: 'meta', label: 'Rating and keywords', make: () => ({ type: 'meta' }) },
  { type: 'export', label: 'Export', make: () => ({ type: 'export', settings: structuredClone(BUILTIN_EXPORTS[1].settings) }) },
]
const NAME = Object.fromEntries([...ADD.map((a) => [a.type, a.label]), ['settings', 'Saved settings']]) as Record<RecipeStep['type'], string>
const TUNABLE = new Set<RecipeStep['type']>(['preset', 'settings', 'autoTone', 'blemish', 'crop', 'meta', 'export'])
const ASPECTS = [{ value: '1.5', label: '3:2' }, { value: '1.3333', label: '4:3' }, { value: '1.25', label: '5:4' }, { value: '1', label: 'Square' }, { value: '1.7778', label: '16:9' }, { value: '2.7083', label: '65:24 panorama' }]

function ExportStep({ s, set }: { s: Step<'export'>; set(x: RecipeStep): void }) {
  const [browse, setBrowse] = useState(false), [l, setL] = useState<FsListing | null>(null), x = s.settings
  return <><div className="ef"><span>Save to</span><div className="grow"><Segmented label="Save to" value={x.dest || browse ? 'folder' : 'beside'} onChange={(v) => { setBrowse(v === 'folder'); if (v === 'beside') set({ ...s, settings: { ...x, dest: '' } }) }} options={[{ value: 'beside', label: 'Exports folder beside each original' }, { value: 'folder', label: 'One folder' }]} />
    {x.dest && !browse && <div className="dest"><span title={x.dest}>{x.dest}</span><Button size="sm" onClick={() => setBrowse(true)}>Change</Button></div>}
    {browse && <div className="inline-fb"><FolderBrowser compact initial={x.dest || undefined} onListing={setL} /><Button size="sm" disabled={!l} onClick={() => { set({ ...s, settings: { ...x, dest: l!.path } }); setBrowse(false) }}>Use this folder</Button></div>}</div></div>
    <ExportForm s={x} set={(p) => set({ ...s, settings: { ...x, ...p } })} /></>
}

function Tune({ s, set, source }: { s: RecipeStep; set(x: RecipeStep): void; source?: string }) {
  const presets = useStyles((x) => x.presets)
  switch (s.type) {
    case 'preset': { const groups = [...new Set(presets.map((p) => p.group))]; return <>
      <label className="tf"><span>Preset</span><select className="sel" value={s.presetId} onChange={(e) => set({ ...s, presetId: e.target.value })}>{!presets.some((p) => p.id === s.presetId) && <option value={s.presetId}>Choose a preset</option>}{groups.map((g) => <optgroup key={g} label={g}>{presets.filter((p) => p.group === g).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</optgroup>)}</select></label>
      <Slider label="Strength" min={0} max={200} defaultValue={100} value={s.amount} onChange={(amount) => set({ ...s, amount })} format={(v) => `${v}%`} /></> }
    case 'settings': { const have = SECTIONS.filter((x) => (s.edit as any)[x.key] !== undefined); return <>
      <div className="cols">{have.map((x) => <Checkbox key={x.key} label={x.label} checked={s.sections.includes(x.key)} onChange={(v) => set({ ...s, sections: SECTIONS.map((y) => y.key).filter((k) => (k === x.key ? v : s.sections.includes(k))) })} />)}</div>
      {source && <Button size="sm" onClick={async () => { const n = stepsFromPhoto(await currentEdit(source), source)[0]; if (n) set(n) }}>{`Take settings from ${nameOf(source)}`}</Button>}</> }
    case 'autoTone': return <Slider label="Strength" min={0} max={100} defaultValue={70} value={s.strength} onChange={(strength) => set({ ...s, strength })} format={(v) => `${v}%`} />
    case 'blemish': return <><Segmented label="What to remove" value={s.scope} onChange={(scope) => set({ ...s, scope })} options={[{ value: 'skin', label: 'Skin blemishes' }, { value: 'dust', label: 'Sensor dust' }, { value: 'all', label: 'Both' }]} />
      <Slider label="Sensitivity" min={0} max={100} defaultValue={50} value={s.sensitivity} onChange={(sensitivity) => set({ ...s, sensitivity })} format={(v) => String(v)} /></>
    case 'crop': return <><Select label="Shape" value={ASPECTS.find((a) => Math.abs(+a.value - Math.max(s.aspect, 1 / s.aspect)) < 0.01)?.value ?? String(s.aspect)} onChange={(v) => set({ ...s, aspect: +v })} options={ASPECTS} /><p className="hint0">Centered. Portrait photos stay portrait.</p></>
    case 'meta': return <><div className="ef"><span>Rating</span><div><Select label="Rating" value={String(s.rating ?? '')} onChange={(v) => set({ ...s, rating: v === '' ? undefined : +v })} options={[{ value: '', label: 'Leave as is' }, ...[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: '★'.repeat(n) })), { value: '0', label: 'Remove rating' }]} /></div></div>
      <div className="ef"><span>Label</span><div><LabelDots value={[s.label ?? null]} onPick={(l) => set({ ...s, label: s.label === l ? undefined : l })} /></div></div>
      <TextField label="Add keywords" placeholder="Separate with commas" value={(s.addKeywords ?? []).join(', ')} onChange={(v) => set({ ...s, addKeywords: v ? v.split(/,\s*/) : undefined })} /><TextField label="Copyright" value={s.copyright ?? ''} onChange={(v) => set({ ...s, copyright: v || undefined })} /></>
    case 'export': return <ExportStep s={s} set={set} />
    default: return null
  }
}

export function RecipeEditor({ draft, set, source, ids }: { draft: Draft; set(p: Partial<Draft>): void; source?: string; ids: string[] }) {
  const [open, setOpen] = useState<number | null>(draft.steps.length === 1 ? 0 : null), [drag, setDrag] = useState<number | null>(null), [over, setOver] = useState<number | null>(null)
  const { steps } = draft
  const put = (s: RecipeStep[]) => set({ steps: s })
  const move = (from: number, to: number) => { if (to < 0 || to >= steps.length || from === to) return; const s = [...steps], [x] = s.splice(from, 1); s.splice(to, 0, x); put(s); setOpen((o) => (o === from ? to : o === null ? null : o > from && o <= to ? o - 1 : o < from && o >= to ? o + 1 : o)); return to }
  const add = (s: RecipeStep) => { put([...steps, s]); setOpen(TUNABLE.has(s.type) ? steps.length : null) }
  return <div className="red">
    <div className="red-l">
      <TextField label="Name" autoFocus placeholder="Wedding, warm" value={draft.name} onChange={(name) => set({ name })} />
      <TextField label="Description" placeholder="Optional" value={draft.description} onChange={(description) => set({ description })} />
      <div className="tf"><span>Start from</span><Segmented label="Start from" value={draft.base} onChange={(base) => set({ base })} options={[{ value: 'onTop', label: 'Each photo’s current edit' }, { value: 'fresh', label: 'A clean slate' }]} />
        <p className="hint0">{draft.base === 'fresh' ? 'Other edits are cleared first. Crop, rotation, perspective, healing and masks are kept.' : 'The steps go on top of what is already there.'}</p></div>
      <PreviewStrip ids={ids} recipe={{ ...draft, id: 'draft' }} max={4} />
    </div>
    <div className="red-r">
      <h3>Steps, in order</h3>
      <ol className="steps">{steps.map((s, i) => { const isOpen = open === i, tune = TUNABLE.has(s.type); return <li key={i} className={`${isOpen ? 'open' : ''}${over === i && drag !== null && drag !== i ? (drag < i ? ' after' : ' before') : ''}${drag === i ? ' dragging' : ''}`}
        onDragOver={(e) => { if (drag !== null) { e.preventDefault(); setOver(i) } }} onDrop={(e) => { e.preventDefault(); if (drag !== null) move(drag, i); setDrag(null); setOver(null) }}>
        <div className="step-h">
          <span className="grip" draggable title="Drag to reorder" onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', NAME[s.type]); setDrag(i) }} onDragEnd={() => { setDrag(null); setOver(null) }}><GripVertical size={14} /></span>
          <button type="button" className="step-n" disabled={!tune} aria-expanded={tune ? isOpen : undefined} onClick={() => setOpen(isOpen ? null : i)}><b>{NAME[s.type]}</b><span>{stepText(s)}</span></button>
          <IconButton label={`Move ${NAME[s.type]} up`} disabled={!i} onClick={() => move(i, i - 1)}><ArrowUp size={14} /></IconButton><IconButton label={`Move ${NAME[s.type]} down`} disabled={i === steps.length - 1} onClick={() => move(i, i + 1)}><ArrowDown size={14} /></IconButton>
          <IconButton label={`Remove ${NAME[s.type]}`} onClick={() => { put(steps.filter((_, k) => k !== i)); setOpen(null) }}><X size={14} /></IconButton></div>
        {isOpen && tune && <div className="step-b"><Tune s={s} source={source} set={(x) => put(steps.map((y, k) => (k === i ? x : y)))} /></div>}</li> })}</ol>
      {!steps.length && <p className="hint0">Add the first step. They run from top to bottom on every photo.</p>}
      {steps.length > 1 && steps.some((s) => s.type === 'meta') && <p className="hint0">Ratings and keywords are always written first, so exported files carry them.</p>}
      <div className="add">{ADD.map((a) => <Button key={a.type} size="sm" icon={<Plus size={13} />} onClick={() => add(a.make())}>{a.label}</Button>)}
        {source && <Button size="sm" icon={<Plus size={13} />} onClick={async () => { const n = stepsFromPhoto(await currentEdit(source), source)[0]; if (n) add(n) }}>Settings from this photo</Button>}</div>
    </div>
  </div>
}
