/** Global keys. Develop owns its own while it is open; switching views and opening dialogs work everywhere. */
import { useEffect } from 'react'
import { copySettings, pasteToSelection } from '../batch/run'
import { gridNav } from '../library/Grid'
import { toggleZoom } from '../library/Loupe'
import * as act from '../library/actions'
import { LABELS } from '../library/marks'
import { useLibrary } from '../state/library'
import { openBatch, openCopySettings, openExport, openImport, openRemove, openSettings, openShortcuts, openSync } from './dialogs'
import { goCompare, goDevelop, goGrid, goLoupe } from './nav'
import { setPref, togglePanels, usePrefs } from './prefs'
import { undoLast } from './session'

const within = (t: EventTarget | null, what: string) => !!(t as Element | null)?.closest?.(what)
const toggleFullScreen = () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => {}))
const EVERYWHERE: Record<string, () => void> = { '⌘⇧e': () => openExport(), '⌘⇧i': openImport, '⇧r': () => openBatch(), g: goGrid, e: goLoupe, d: goDevelop }

/** false = not one of ours */
function handle(e: KeyboardEvent): void | false {
  const s = useLibrary.getState(), mod = e.metaKey || e.ctrlKey, k = e.key.length === 1 ? e.key.toLowerCase() : e.key
  // ---- everywhere
  if (k === '?' && !mod) return openShortcuts()
  if (mod && k === ',') return openSettings()
  if (e.altKey) return false
  const go = EVERYWHERE[(mod ? '⌘' : '') + (e.shiftKey ? '⇧' : '') + k]
  if (go) return go()
  if (s.view === 'develop' || !s.photos.size) return false

  // ---- library
  const grid = s.view === 'grid', one = !grid && s.activeId ? [s.activeId] : undefined
  if (mod) {
    if (k === 'a') s.selectAll()
    else if (k === 'd') s.selectNone()
    else if (k === 'c') { const id = s.activeId ?? s.targets()[0]; if (!id) return false; e.shiftKey ? openCopySettings(id) : void copySettings(id) }
    else if (k === 'v') void pasteToSelection()
    else if (k === 's' && e.shiftKey) openSync()
    else if (k === 'z' && !e.shiftKey) undoLast()
    else if (k === "'") void act.virtualCopy()
    else if (k === 'f') document.getElementById('search')?.focus()
    else if (k === 'Backspace' || k === 'Delete') openRemove(one)
    else return false
    return
  }
  if (k.startsWith('Arrow')) {
    if (within(e.target, 'input[type=range], [role=slider]')) return false
    const d = k === 'ArrowRight' || k === 'ArrowDown' ? 1 : -1, sideways = k === 'ArrowLeft' || k === 'ArrowRight'
    if (s.view === 'compare') {
      if (!sideways) return false
      const ids = s.visible.filter((i) => s.selection.has(i))
      return useLibrary.setState({ activeId: ids[(ids.indexOf(s.activeId ?? '') + d + ids.length) % ids.length] ?? null })
    }
    return grid && !sideways ? gridNav.vertical(d, e.shiftKey) : gridNav.horizontal(d, grid && e.shiftKey)
  }
  switch (k) {
    case 'c': return goCompare()
    case 'p': return act.flag('pick', one, false)
    case 'x': return act.flag('reject', one, false)
    case 'u': return act.flag(null, one)
    case '/': if (!grid) goGrid(); return document.getElementById('search')?.focus()
    case '\\': return setPref({ filterBar: !usePrefs.getState().filterBar })
    case 'i': if (s.view === 'loupe') setPref({ loupeInfo: !usePrefs.getState().loupeInfo }); return
    case 'f': return toggleFullScreen()
    case 'z': if (!grid) toggleZoom(); return
    case '-': return s.setThumbSize(Math.max(100, s.thumbSize - 30))
    case '=': case '+': return s.setThumbSize(Math.min(460, s.thumbSize + 30))
    case 'Home': case 'End': return gridNav.edge(k === 'End')
    case 'PageUp': case 'PageDown': if (grid) gridNav.page(k === 'PageUp' ? -1 : 1); return
    case 'Backspace': case 'Delete': if (s.targets().length) openRemove(one); return
    case 'Escape': return grid ? s.selectNone() : goGrid()
    case ' ': case 'Enter': if (within(e.target, 'button, a, input, [role=slider]')) return false; return grid ? goLoupe() : k === ' ' ? toggleZoom() : goGrid()
    // Lightroom's Tab hides the side panels. Once focus is on a control, Tab moves focus as usual.
    case 'Tab': return e.shiftKey || (document.activeElement && document.activeElement !== document.body) ? false : togglePanels()
  }
  if (/^[0-5]$/.test(k)) return act.rate(+k, one)
  if (/^[6-9]$/.test(k)) return act.label(LABELS[+k - 6], one)
  return false
}

export function useShortcuts() {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || within(e.target, 'input:not([type=checkbox]):not([type=range]):not([type=radio]), textarea, select, [contenteditable=true]') || document.querySelector('dialog[open], .menu')) return
      if (handle(e) !== false) e.preventDefault()
    }
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [])
}
