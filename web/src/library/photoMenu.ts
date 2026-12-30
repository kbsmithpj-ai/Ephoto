import { MAC, type MenuItem } from '../ui/kit'
import { lib, useLibrary } from '../state/library'
import { useDevelop } from '../state/develop'
import { openBatch, openBlemish, openCopySettings, openExport, openLocate, openRecipeFromPhoto, openRemove, openApply } from '../shell/dialogs'
import { applyPresetTo, copySettings, nPhotos, pasteToSelection, resetEdits, runRecipeJob, useStyles } from '../batch/run'
import type { Preset } from '../types/models'
import { PRESET_GROUPS } from '../presets'
import { capital } from './format'
import { LABELS, labelKey } from './marks'
import * as act from './actions'

export const mod = MAC ? '⌘' : 'Ctrl+'

export function presetMenu(presets: Preset[], onPick: (p: Preset) => void): MenuItem[] {
  if (!presets.length) return [{ label: 'No presets yet', disabled: true }]
  return [...new Set([...PRESET_GROUPS, ...presets.map((p) => p.group)])]
    .map((g) => ({ label: g, children: presets.filter((p) => p.group === g).map((p) => ({ label: p.name, onSelect: () => onPick(p) })) })).filter((x) => x.children.length)
}

/** right-click menu for one photo or the selection it belongs to */
export function photoMenu(id: string): MenuItem[] {
  const s = lib()
  const ids = s.selection.has(id) ? s.targets() : [id], many = ids.length > 1
  const first = s.photos.get(id)!, { recipes, presets } = useStyles.getState()
  const manual = s.collections.filter((c) => c.kind === 'manual')
  const inCol = manual.find((c) => s.source.kind === 'collection' && c.id === s.source.id)
  const clip = useDevelop.getState().clipboard
  return [
    { label: 'Open in Develop', keys: 'D', onSelect: () => { useLibrary.setState({ activeId: id }); s.setView('develop') } },
    many ? { label: `Compare ${ids.length} photos`, keys: 'C', onSelect: () => s.setView('compare') } : { label: 'View larger', keys: 'E', onSelect: () => { s.select(id); s.setView('loupe') } },
    'sep',
    { label: many ? `Apply recipe to ${ids.length}…` : 'Apply recipe…', keys: '⇧R', onSelect: () => openBatch(ids) },
    { label: many ? `Remove blemishes from ${ids.length}…` : 'Remove blemishes…', keys: 'Q', onSelect: () => openBlemish(ids) },
    { label: 'Recipes', disabled: !recipes.length, children: recipes.slice(0, 14).map((r) => ({ label: r.name, onSelect: () => void runRecipeJob(r, ids) })) },
    { label: 'Presets', children: presetMenu(presets, (p) => void applyPresetTo(p, ids)) },
    { label: 'Copy settings', keys: `${mod}C`, onSelect: () => void copySettings(id) },
    { label: 'Copy chosen settings…', keys: `${mod}⇧C`, onSelect: () => openCopySettings(id) },
    { label: clip?.fromName ? `Paste settings from ${clip.fromName}` : 'Paste settings', keys: `${mod}V`, disabled: !clip, onSelect: () => void pasteToSelection(ids) },
    { label: 'Apply edit to others…', keys: `${mod}⇧S`, onSelect: () => openApply(ids, first.edited ? id : undefined) },
    { label: 'New recipe from this edit…', disabled: !first.edited, onSelect: () => openRecipeFromPhoto(id) },
    { label: many ? 'Remove edits' : 'Remove edit', disabled: !ids.some((i) => s.photos.get(i)?.edited), onSelect: () => void resetEdits(ids) },
    'sep',
    { label: 'Flag', children: ([['Pick', 'P', 'pick'], ['Reject', 'X', 'reject'], ['Unflagged', 'U', null]] as const).map(([label, keys, f]) => ({ label, keys, checked: first.flag === f, onSelect: () => act.flag(f, ids, false) })) },
    { label: 'Rating', children: [5, 4, 3, 2, 1, 0].map((n) => ({ label: n ? '★'.repeat(n) : 'None', keys: String(n), checked: first.rating === n, onSelect: () => act.rate(n, ids) })) },
    { label: 'Color label', children: [...LABELS.map((l) => ({ label: capital(l), keys: labelKey(l), checked: first.label === l, onSelect: () => { if (first.label !== l) act.label(l, ids) } })), { label: 'None', checked: !first.label, onSelect: () => act.label(null, ids) }] },
    { label: 'Add to collection', disabled: !manual.length, children: manual.map((c) => ({ label: c.name, onSelect: () => void act.addToCollection(c.id, ids) })) },
    ...(inCol ? [{ label: `Remove from ${inCol.name}`, onSelect: () => void act.removeFromCollection(inCol.id, ids) }] : []),
    'sep',
    { label: 'Make a virtual copy', keys: `${mod}'`, onSelect: () => void act.virtualCopy(ids) },
    { label: many ? `Export ${nPhotos(ids.length)}…` : 'Export…', keys: `${mod}⇧E`, onSelect: () => openExport(ids) },
    ...(first.missing ? [{ label: 'Find original file…', onSelect: () => openLocate(first) }] : []),
    { label: MAC ? 'Show in Finder' : 'Show in folder', disabled: first.missing, onSelect: () => act.reveal(id) },
    { label: many ? `Remove ${ids.length} photos…` : 'Remove photo…', keys: MAC ? '⌫' : 'Del', danger: true, onSelect: () => openRemove(ids) },
  ]
}
