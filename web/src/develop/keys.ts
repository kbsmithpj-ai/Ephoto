/** Develop keyboard shortcuts. Global ones (G, E, D, Shift R, ?) live in shell/useShortcuts. */
import { useEffect } from 'react'
import * as act from '../library/actions'
import { openCopySettings, openSync } from '../batch'
import { openExport } from '../shell/dialogs'
import { useDevelop } from '../state/develop'
import { cancelCrop, deleteMask, dev, flip, rotate90, setTool, stepPhoto, ui } from './actions'
import { resizeBrush } from './Stage'
import { nudgeCrop, swapCropAspect } from './tools/CropTool'
import { deleteHeal, rerollHeal } from './tools/heal'
import { startMask } from './tools/MaskPanel'
import { toggleZoom, zoomBy } from './view'
import { CROP_OVERLAYS, useUi } from './ui'

const typing = (t: EventTarget | null) => { const e = t as HTMLElement | null; return !!e?.closest?.('input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea, select, [contenteditable=true]') }
const blocked = (e: KeyboardEvent) => e.defaultPrevented || e.isComposing || typing(e.target) || !!document.querySelector('dialog[open], .menu')
const zoomCentre = (f: number) => { const s = ui().stage; zoomBy(f, { x: s.w / 2, y: s.h / 2 }) }

function togglePanels() { const { left, right } = ui(), show = !(left || right); ui().set({ left: show, right: show }) }
function openMask(k: 'brush' | 'linear' | 'radial') { if (dev().tool !== 'mask') setTool('mask'); startMask(k) }
function escape(): boolean {
  const u = ui(), d = dev()
  if (u.targeted) { u.set({ targeted: null }); return true }
  if (u.levelTool) { u.set({ levelTool: false }); return true }
  if (u.drawing) { u.set({ drawing: null }); return true }
  if (u.blemish.drawing) { u.patch('blemish', { drawing: false }); return true }
  if (d.tool === 'crop') { cancelCrop(); return true }
  if (d.tool === 'heal' && u.blemish.spots) { u.patch('blemish', { spots: null, excluded: new Set() }); return true }
  if (d.activeHealId || d.activeMaskId) { d.set({ activeHealId: null, activeMaskId: null }); return true }
  if (d.tool !== 'none') { setTool(d.tool); return true }
  if (d.compareSplit !== null) { d.set({ compareSplit: null }); return true }
  return false
}

function handle(e: KeyboardEvent): boolean {
  const mod = e.metaKey || e.ctrlKey, k = e.key.length === 1 ? e.key.toLowerCase() : e.key, d = dev(), u = ui()
  // until this photo's own edit has arrived the store still holds the last photo's: nothing may read or change it
  if (!d.info && ((mod && /^[zycvsr[\]{}]$/.test(k)) || (!mod && !/^(Arrow|Tab|Escape|[0-5pux]$)/.test(k)))) return true
  if (mod) {
    if (e.altKey) return false
    switch (k) {
      case 'z': e.shiftKey ? d.redo() : d.undo(); return true
      case 'y': d.redo(); return true
      case 'c': if (!d.photoId) return false; e.shiftKey ? openCopySettings(d.photoId) : d.copy(); return true
      case 'v': d.paste(); return true
      case 's': if (e.shiftKey) openSync(); else void d.flush(); return true
      case 'e': openExport(); return true
      case 'r': if (e.shiftKey) { d.resetAll(); return true } return false
      case '[': case '{': rotate90(-1); return true
      case ']': case '}': rotate90(1); return true
      case '=': case '+': zoomCentre(1.4); return true
      case '-': zoomCentre(1 / 1.4); return true
      case "'": void act.virtualCopy(); return true
    }
    return false
  }
  if (e.altKey && k !== 'Alt') return false
  const crop = d.tool === 'crop', heal = d.tool === 'heal', mask = d.tool === 'mask'
  switch (k) {
    case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
      const s = k === 'ArrowLeft' || k === 'ArrowUp' ? -1 : 1, x = k === 'ArrowLeft' || k === 'ArrowRight'
      if (crop) { const n = e.shiftKey ? 100 : 10; nudgeCrop(x ? s * n : 0, x ? 0 : s * n) } else if (x) stepPhoto(s); else return false
      return true
    }
    case 'Enter': if (!crop || (e.target as Element)?.closest?.('button')) return false; setTool('crop'); return true
    case 'Escape': return escape()
    case 'Tab': {
      // moving through controls by keyboard keeps working; after a click or drag Tab hides the panels
      const el = document.activeElement as HTMLElement | null
      if (e.shiftKey || (el && el !== document.body && !pointerLast)) { pointerLast = false; document.querySelector('.dv')?.removeAttribute('data-pointer'); return false }
      el?.blur(); togglePanels(); return true
    }
    case 'Delete': case 'Backspace': return heal ? deleteHeal() : mask && d.activeMaskId ? (deleteMask(d.activeMaskId), true) : false
    case 'r': if (e.shiftKey) return false; setTool('crop'); return true
    case 'q': setTool('heal'); return true
    case 'w': setTool(e.shiftKey ? 'mask' : 'wbPicker'); return true
    case 'k': openMask('brush'); return true
    case 'm': openMask(e.shiftKey ? 'radial' : 'linear'); return true
    case 'z': toggleZoom(); return true
    case 'y': d.set({ compareSplit: d.compareSplit === null ? 0.5 : null, before: false }); return true
    case 'j': { const on = !(d.clipping.shadows && d.clipping.highlights); d.set({ clipping: { shadows: on, highlights: on } }); return true }
    case 'v': { const on = !d.edit.bw.enabled; d.update({ bw: { enabled: on } }, on ? 'Black & white' : 'Color'); return true }
    case 'h': if (!heal) return false; u.set({ pins: !u.pins }); return true
    case 'a': if (!heal) return false; u.set({ spotView: !u.spotView }); return true
    case '/': if (heal) { rerollHeal(); return true } return false
    case 'o': if (crop) { u.set({ cropOverlay: CROP_OVERLAYS[(CROP_OVERLAYS.indexOf(u.cropOverlay) + 1) % CROP_OVERLAYS.length] }); return true } if (mask) { u.set({ maskOverlay: !u.maskOverlay }); return true } return false
    case '[': case '{': if (heal || mask) { resizeBrush(1 / 1.15); return true } return false
    case ']': case '}': if (heal || mask) { resizeBrush(1.15); return true } return false
    case 'x': if (crop) { swapCropAspect(); return true } act.flag('reject', d.photoId ? [d.photoId] : undefined, false); return true
    case 'p': act.flag('pick', d.photoId ? [d.photoId] : undefined, false); return true
    case 'u': act.flag(null, d.photoId ? [d.photoId] : undefined); return true
  }
  if (/^[0-5]$/.test(k) && d.photoId) { act.rate(+k, [d.photoId]); return true }
  return false
}

let pointerLast = false
export function useDevelopKeys() {
  useEffect(() => {
    let beforeAt = 0
    const down = (e: KeyboardEvent) => {
      if (e.key === 'Alt') ui().set({ altHeld: true })
      if (blocked(e)) return
      if (e.key === ' ') { if ((e.target as Element)?.closest?.('button, a, [role=slider]')) (e.target as HTMLElement).blur?.(); e.preventDefault(); if (!ui().spaceHeld) ui().set({ spaceHeld: true }); return }
      if (e.key === '\\' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); if (e.repeat) return; beforeAt = e.timeStamp; useDevelop.setState((s) => ({ before: !s.before })); return }
      if (handle(e)) e.preventDefault()
    }
    const up = (e: KeyboardEvent) => {
      if (e.key === 'Alt') ui().set({ altHeld: false })
      if (e.key === ' ') ui().set({ spaceHeld: false })
      // tap toggles the original, holding shows it until release
      if (e.key === '\\' && e.timeStamp - beforeAt > 350) useDevelop.setState({ before: false })
    }
    // a click must not leave a keyboard focus ring behind, so the root says which one was used last
    const mark = (p: boolean) => { pointerLast = p; document.querySelector('.dv')?.toggleAttribute('data-pointer', p) }
    const pointer = () => mark(true), arrows = (e: KeyboardEvent) => { if (e.key.startsWith('Arrow')) mark(false) }
    addEventListener('pointerdown', pointer, true); addEventListener('keydown', arrows)
    const blur = () => ui().set({ spaceHeld: false, altHeld: false })
    addEventListener('keydown', down); addEventListener('keyup', up); addEventListener('blur', blur)
    return () => { removeEventListener('pointerdown', pointer, true); removeEventListener('keydown', arrows); removeEventListener('keydown', down); removeEventListener('keyup', up); removeEventListener('blur', blur) }
  }, [])
}
export { flip, useUi }
