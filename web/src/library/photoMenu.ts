import type { MenuItem } from '../ui/kit'
import { useLibrary } from '../state/library'
import { useDevelop } from '../state/develop'
import { openBatch, openCopySettings, openExport, openLocate, openRecipeFromPhoto, openRemove, openSync } from '../shell/dialogs'
import { applyPresetTo, copySettings, nPhotos, pasteToSelection, resetEdits, runRecipeJob, useStyles } from '../batch/run'
import { SECTIONS } from '../types/edits'
import type { Preset } from '../types/models'
import { PRESET_GROUPS } from '../presets'
import { LABELS, labelName, LABEL_KEYS } from './marks'
import * as act from './actions'

export const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+'
export const del = /Mac/.test(navigator.platform) ? '⌫' : 'Del'

export function presetMenu(presets: Preset[], onPick: (p: Preset) => void): MenuItem[] {
  if (!presets.length) return [{ label: 'No presets yet', disabled: true }]
  const groups = [...new Set([...PRESET_GROUPS, ...presets.map((p) => p.group)])]
  return groups.map((g) => ({ g, ps: presets.filter((p) => p.group === g) })).filter((x) => x.ps.length)
    .map(({ g, ps }) => ({ label: g, children: ps.map((p) => ({ label: p.name, onSelect: () => onPick(p) })) }))
}

/** right-click menu for one photo or the selection it belongs to */
export function photoMenu(id: string): MenuItem[] {
  const s = useLibrary.getState()
  const ids = s.selection.has(id) ? s.targets() : [id], many = ids.length > 1
  const first = s.photos.get(id)!, { recipes, presets } = useStyles.getState()
  const manual = s.collections.filter((c) => c.kind === 'manual')
  const inCol = s.source.kind === 'collection' ? s.collections.find((c) => c.kind === 'manual' && c.id === (s.source as any).id) : undefined
  const clip = useDevelop.getState().clipboard
  return [
    { label: 'Open in Develop', keys: 'D', onSelect: () => { useLibrary.setState({ activeId: id }); s.setView('develop') } },
    many ? { label: `Compare ${ids.length} photos`, keys: 'C', onSelect: () => s.setView('compare') } : { label: 'View larger', keys: 'E', onSelect: () => { s.setSelection([id], id); s.setView('loupe') } },
    'sep',
    { label: many ? `Apply recipe to ${ids.length}…` : 'Apply recipe…', keys: '⇧R', onSelect: () => openBatch(ids) },
    { label: 'Recipes', disabled: !recipes.length, children: recipes.slice(0, 14).map((r) => ({ label: r.name, onSelect: () => void runRecipeJob(r, ids) })) },
    { label: 'Presets', children: presetMenu(presets, (p) => void applyPresetTo(p, ids)) },
    { label: 'Copy settings', keys: `${mod}C`, onSelect: () => void copySettings(id, SECTIONS.filter((x) => x.on).map((x) => x.key)) },
    { label: 'Copy chosen settings…', keys: `${mod}⇧C`, onSelect: () => openCopySettings(id) },
    { label: clip?.fromName ? `Paste settings from ${clip.fromName}` : 'Paste settings', keys: `${mod}V`, disabled: !clip, onSelect: () => void pasteToSelection(ids) },
    ...(many ? [{ label: 'Sync settings…', keys: `${mod}⇧S`, onSelect: () => openSync(ids) }] : []),
    { label: 'New recipe from this edit…', disabled: !first.edited, onSelect: () => openRecipeFromPhoto(id) },
    { label: many ? 'Remove edits' : 'Remove edit', disabled: !ids.some((i) => s.photos.get(i)?.edited), onSelect: () => void resetEdits(ids) },
    'sep',
    { label: 'Flag', children: [{ label: 'Pick', keys: 'P', checked: first.flag === 'pick', onSelect: () => act.flag('pick', ids, false) }, { label: 'Reject', keys: 'X', checked: first.flag === 'reject', onSelect: () => act.flag('reject', ids, false) }, { label: 'Unflagged', keys: 'U', checked: !first.flag, onSelect: () => act.flag(null, ids) }] },
    { label: 'Rating', children: [5, 4, 3, 2, 1, 0].map((n) => ({ label: n ? '★'.repeat(n) : 'None', keys: String(n), checked: first.rating === n, onSelect: () => act.rate(n, ids) })) },
    { label: 'Color label', children: [...LABELS.map((l) => ({ label: labelName(l), keys: LABEL_KEYS[l], checked: first.label === l, onSelect: () => { if (first.label !== l) act.label(l, ids) } })), { label: 'None', checked: !first.label, onSelect: () => act.label(null, ids) }] },
    { label: 'Add to collection', disabled: !manual.length, children: manual.map((c) => ({ label: c.name, onSelect: () => void act.addToCollection(c.id, ids) })) },
    ...(inCol ? [{ label: `Remove from ${inCol.name}`, onSelect: () => void act.removeFromCollection(inCol.id, ids) }] : []),
    'sep',
    { label: 'Make a virtual copy', keys: `${mod}'`, onSelect: () => void act.virtualCopy(ids) },
    { label: `Export ${many ? nPhotos(ids.length) : ''}…`.replace(' …', '…'), keys: `${mod}⇧E`, onSelect: () => openExport(ids) },
    ...(first.missing ? [{ label: 'Find original file…', onSelect: () => openLocate(id) }] : []),
    { label: /Mac/.test(navigator.platform) ? 'Show in Finder' : 'Show in folder', disabled: first.missing, onSelect: () => act.reveal(id) },
    { label: many ? `Remove ${ids.length} photos…` : 'Remove photo…', keys: del, danger: true, onSelect: () => openRemove(ids) },
  ]
}
