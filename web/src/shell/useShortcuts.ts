/** Global keys. Develop owns its own while it is open; switching views and opening dialogs work everywhere. */
import { useEffect } from 'react'
import { SECTIONS } from '../types/edits'
import { copySettings, pasteToSelection } from '../batch/run'
import { gridNav } from '../library/Grid'
import { toggleZoom } from '../library/Loupe'
import * as act from '../library/actions'
import { useLibrary } from '../state/library'
import { openBatch, openCopySettings, openExport, openImport, openRemove, openSettings, openShortcuts, openSync } from './dialogs'
import { goCompare, goDevelop, goGrid, goLoupe } from './nav'
import { setPref, togglePanels, usePrefs } from './prefs'
import { undoLast } from './session'

const typing = (t: EventTarget | null) => { const e = t as HTMLElement | null; return !!e?.closest?.('input:not([type=checkbox]):not([type=range]):not([type=radio]), textarea, select, [contenteditable=true]') }
const onControl = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.('button, a, input, [role=slider]')
export function toggleFullScreen() { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen?.().catch(() => {}) }
const LABEL = ['red', 'yellow', 'green', 'blue'] as const

function handle(e: KeyboardEvent): boolean {
  const s = useLibrary.getState(), mod = e.metaKey || e.ctrlKey, k = e.key.length === 1 ? e.key.toLowerCase() : e.key
  // ---- everywhere
  if (k === '?' && !mod) { openShortcuts(); return true }
  if (mod && e.shiftKey && !e.altKey) {
    if (k === 'e') { openExport(); return true }
    if (k === 'i') { openImport(); return true }
  }
  if (mod && k === ',') { openSettings(); return true }
  if (!mod && !e.altKey) {
    if (e.shiftKey && k === 'r') { openBatch(); return true }
    if (!e.shiftKey && k === 'g') { goGrid(); return true }
    if (!e.shiftKey && k === 'e') { goLoupe(); return true }
    if (!e.shiftKey && k === 'd') { goDevelop(); return true }
  }
  if (s.view === 'develop' || !s.photos.size) return false

  // ---- library
  const grid = s.view === 'grid', one = !grid && s.activeId ? [s.activeId] : undefined
  if (mod) {
    if (e.altKey) return false
    if (k === 'a') s.selectAll()
    else if (k === 'd') s.selectNone()
    else if (k === 'c') { const id = s.activeId ?? s.targets()[0]; if (!id) return false; e.shiftKey ? openCopySettings(id) : void copySettings(id, SECTIONS.filter((x) => x.on).map((x) => x.key)) }
    else if (k === 'v') void pasteToSelection()
    else if (k === 's' && e.shiftKey) openSync()
    else if (k === 'z' && !e.shiftKey) undoLast()
    else if (k === "'") void act.virtualCopy()
    else if (k === 'f') document.getElementById('search')?.focus()
    else if (k === 'Backspace' || k === 'Delete') openRemove(one)
    else return false
    return true
  }
  if (e.altKey) return false
  const slider = (e.target as HTMLElement | null)?.closest?.('input[type=range], [role=slider]')
  if (k.startsWith('Arrow')) {
    if (slider) return false
    if (s.view === 'compare') { if (k === 'ArrowUp' || k === 'ArrowDown') return false; const ids = s.visible.filter((i) => s.selection.has(i)); const i = ids.indexOf(s.activeId ?? ''); useLibrary.setState({ activeId: ids[(i + (k === 'ArrowRight' ? 1 : -1) + ids.length) % ids.length] ?? null }); return true }
    if (k === 'ArrowLeft' || k === 'ArrowRight') gridNav.horizontal(k === 'ArrowRight' ? 1 : -1, grid && e.shiftKey)
    else if (grid) gridNav.vertical(k === 'ArrowDown' ? 1 : -1, e.shiftKey)
    else gridNav.horizontal(k === 'ArrowDown' ? 1 : -1, false)
    return true
  }
  switch (k) {
    case 'c': goCompare(); return true
    case 'p': act.flag('pick', one, false); return true
    case 'x': act.flag('reject', one, false); return true
    case 'u': act.flag(null, one); return true
    case '/': if (s.view !== 'grid') goGrid(); document.getElementById('search')?.focus(); return true
    case '\\': setPref({ filterBar: !usePrefs.getState().filterBar }); return true
    case 'i': if (s.view === 'loupe') setPref({ loupeInfo: !usePrefs.getState().loupeInfo }); return true
    case 'f': toggleFullScreen(); return true
    case 'z': if (!grid) toggleZoom(); return true
    case '-': s.setThumbSize(Math.max(100, s.thumbSize - 30)); return true
    case '=': case '+': s.setThumbSize(Math.min(460, s.thumbSize + 30)); return true
    case 'Home': gridNav.edge(false); return true
    case 'End': gridNav.edge(true); return true
    case 'PageUp': if (grid) gridNav.page(-1); return true
    case 'PageDown': if (grid) gridNav.page(1); return true
    case 'Backspace': case 'Delete': if (s.targets().length) openRemove(one); return true
    case 'Escape': if (!grid) goGrid(); else s.selectNone(); return true
    case ' ': case 'Enter': if (onControl(e.target)) return false; if (grid) goLoupe(); else if (k === ' ') toggleZoom(); else goGrid(); return true
    // Lightroom's Tab hides the side panels. Once focus is on a control, Tab moves focus as usual.
    case 'Tab': if (e.shiftKey || (document.activeElement && document.activeElement !== document.body)) return false; togglePanels(); return true
  }
  if (/^[0-5]$/.test(k)) { act.rate(+k, one); return true }
  if (/^[6-9]$/.test(k)) { act.label(LABEL[+k - 6], one); return true }
  return false
}

export function useShortcuts() {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || typing(e.target) || document.querySelector('dialog[open], .menu')) return
      if (handle(e)) e.preventDefault()
    }
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [])
}
