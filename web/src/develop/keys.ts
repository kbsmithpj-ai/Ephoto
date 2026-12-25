/** Develop keyboard shortcuts. Global ones (G, E, D, Shift R, ?) live in shell/useShortcuts. */
import { useEffect } from 'react'
import * as act from '../library/actions'
import { openCopySettings, openSync } from '../batch'
import { openExport } from '../shell/dialogs'
import { cancelCrop, deleteMask, dev, rotate90, setTool, stepPhoto, ui } from './actions'
import { resizeBrush } from './Stage'
import { nudgeCrop, swapCropAspect } from './tools/CropTool'
import { deleteHeal, rerollHeal } from './tools/heal'
import { startMask } from './tools/MaskPanel'
import { toggleZoom, zoomBy } from './view'
import { CROP_OVERLAYS, type CropOverlay } from './ui'

const typing = (t: EventTarget | null) => { const e = t as HTMLElement | null; return !!e?.closest?.('input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea, select, [contenteditable=true]') }
const blocked = (e: KeyboardEvent) => e.defaultPrevented || e.isComposing || typing(e.target) || !!document.querySelector('dialog[open], .menu')
const zoomCentre = (f: number) => { const s = ui().stage; zoomBy(f, [s.w / 2, s.h / 2]) }

function togglePanels() { const { left, right } = ui(), show = !(left || right); ui().set({ left: show, right: show }) }
function openMask(k: 'brush' | 'linear' | 'radial') { if (dev().tool !== 'mask') setTool('mask'); startMask(k) }
function escape(): boolean {
  const u = ui(), d = dev()
  if (u.targeted) u.set({ targeted: null })
  else if (u.levelTool) u.set({ levelTool: false })
  else if (u.drawing) u.set({ drawing: null })
  else if (u.blemish.drawing) u.patch('blemish', { drawing: false })
  else if (d.tool === 'crop') cancelCrop()
  else if (d.tool === 'heal' && u.blemish.spots) u.patch('blemish', { spots: null, excluded: new Set() })
  else if (d.activeHealId || d.activeMaskId) d.set({ activeHealId: null, activeMaskId: null })
  else if (d.tool !== 'none') setTool(d.tool)
  else if (d.compareSplit !== null) d.set({ compareSplit: null })
  else return false
  return true
}

/** true when the key did something here */
function handle(e: KeyboardEvent): boolean {
  const mod = e.metaKey || e.ctrlKey, k = e.key.length === 1 ? e.key.toLowerCase() : e.key, d = dev(), u = ui()
  // until this photo's own edit has arrived the store still holds the last photo's: nothing may read or change it
  if (!d.info && ((mod && /^[zycvsr[\]{}]$/.test(k)) || (!mod && !/^(Arrow|Tab|Escape|[0-5pux]$)/.test(k)))) return true
  if (mod) {
    if (e.altKey) return false
    switch (k) {
      case 'z': e.shiftKey ? d.redo() : d.undo(); break
      case 'y': d.redo(); break
      case 'c': if (!d.photoId) return false; e.shiftKey ? openCopySettings(d.photoId) : d.copy(); break
      case 'v': d.paste(); break
      case 's': if (e.shiftKey) openSync(); else void d.flush(); break
      case 'e': openExport(); break
      case 'r': if (!e.shiftKey) return false; d.resetAll(); break
      case '[': case '{': rotate90(-1); break
      case ']': case '}': rotate90(1); break
      case '=': case '+': zoomCentre(1.4); break
      case '-': zoomCentre(1 / 1.4); break
      case "'": void act.virtualCopy(); break
      default: return false
    }
    return true
  }
  if (e.altKey && k !== 'Alt') return false
  const crop = d.tool === 'crop', heal = d.tool === 'heal', mask = d.tool === 'mask', one = d.photoId ? [d.photoId] : undefined
  switch (k) {
    case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
      const s = k === 'ArrowLeft' || k === 'ArrowUp' ? -1 : 1, x = k === 'ArrowLeft' || k === 'ArrowRight', n = s * (e.shiftKey ? 100 : 10)
      if (crop) nudgeCrop(x ? n : 0, x ? 0 : n); else if (x) stepPhoto(s); else return false
      break
    }
    case 'Enter': if (!crop || (e.target as Element)?.closest?.('button')) return false; setTool('crop'); break
    case 'Escape': return escape()
    case 'Tab': {
      // moving through controls by keyboard keeps working; after a click or drag Tab hides the panels
      const el = document.activeElement as HTMLElement | null
      if (e.shiftKey || (el && el !== document.body && !pointerLast)) { mark(false); return false }
      el?.blur(); togglePanels(); break
    }
    case 'Delete': case 'Backspace': if (heal) return deleteHeal(); if (!mask || !d.activeMaskId) return false; deleteMask(d.activeMaskId); break
    case 'r': if (e.shiftKey) return false; setTool('crop'); break
    case 'q': setTool('heal'); break
    case 'w': setTool(e.shiftKey ? 'mask' : 'wbPicker'); break
    case 'k': openMask('brush'); break
    case 'm': openMask(e.shiftKey ? 'radial' : 'linear'); break
    case 'z': toggleZoom(); break
    case 'y': d.set({ compareSplit: d.compareSplit === null ? 0.5 : null, before: false }); break
    case 'j': { const on = !(d.clipping.shadows && d.clipping.highlights); d.set({ clipping: { shadows: on, highlights: on } }); break }
    case 'v': { const on = !d.edit.bw.enabled; d.update({ bw: { enabled: on } }, on ? 'Black & white' : 'Color'); break }
    case 'h': if (!heal) return false; u.set({ pins: !u.pins }); break
    case 'a': if (!heal) return false; u.set({ spotView: !u.spotView }); break
    case '/': if (!heal) return false; rerollHeal(); break
    case 'o': if (crop) { const all = Object.keys(CROP_OVERLAYS) as CropOverlay[]; u.set({ cropOverlay: all[(all.indexOf(u.cropOverlay) + 1) % all.length] }) } else if (mask) u.set({ maskOverlay: !u.maskOverlay }); else return false; break
    case '[': case '{': case ']': case '}': if (!heal && !mask) return false; resizeBrush(k === '[' || k === '{' ? 1 / 1.15 : 1.15); break
    case 'x': if (crop) swapCropAspect(); else act.flag('reject', one, false); break
    case 'p': act.flag('pick', one, false); break
    case 'u': act.flag(null, one); break
    default: if (!one || !/^[0-5]$/.test(k)) return false; act.rate(+k, one)
  }
  return true
}

/** a click must not leave a keyboard focus ring behind, so the root says which one was used last */
let pointerLast = false
const mark = (pointer: boolean) => { pointerLast = pointer; document.querySelector('.dv')?.toggleAttribute('data-pointer', pointer) }
export function useDevelopKeys() {
  useEffect(() => {
    let beforeAt = 0
    const down = (e: KeyboardEvent) => {
      if (e.key.startsWith('Arrow')) mark(false)
      if (e.key === 'Alt') ui().set({ altHeld: true })
      if (blocked(e)) return
      if (e.key === ' ') { if ((e.target as Element)?.closest?.('button, a, [role=slider]')) (e.target as HTMLElement).blur?.(); e.preventDefault(); if (!ui().spaceHeld) ui().set({ spaceHeld: true }); return }
      if (e.key === '\\' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); if (!e.repeat) { beforeAt = e.timeStamp; dev().set({ before: !dev().before }) } return }
      if (handle(e)) e.preventDefault()
    }
    const up = (e: KeyboardEvent) => {
      if (e.key === 'Alt') ui().set({ altHeld: false })
      if (e.key === ' ') ui().set({ spaceHeld: false })
      // tap toggles the original, holding shows it until release
      if (e.key === '\\' && e.timeStamp - beforeAt > 350) dev().set({ before: false })
    }
    const pointer = () => mark(true), blur = () => ui().set({ spaceHeld: false, altHeld: false })
    addEventListener('pointerdown', pointer, true); addEventListener('keydown', down); addEventListener('keyup', up); addEventListener('blur', blur)
    return () => { removeEventListener('pointerdown', pointer, true); removeEventListener('keydown', down); removeEventListener('keyup', up); removeEventListener('blur', blur) }
  }, [])
}
