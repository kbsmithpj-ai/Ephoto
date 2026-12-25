/** How this window looks. Kept in localStorage: it belongs to the screen, not to the catalog. */
import { create } from 'zustand'
import { lib, useLibrary } from '../state/library'
import { store, stored } from '../ui/stored'

export interface Prefs {
  grid: 'justified' | 'uniform'
  left: boolean; right: boolean; filterBar: boolean
  loupeInfo: boolean
}
const KEY = 'ephoto.ui'
const saved = stored<any>(KEY, {})
export const usePrefs = create<Prefs>(() => ({ grid: 'justified', left: true, right: true, filterBar: true, loupeInfo: true, ...saved.prefs }))
if (saved.thumbSize) useLibrary.setState({ thumbSize: saved.thumbSize })
if (saved.sort) useLibrary.setState({ sort: saved.sort })

const write = () => { const { thumbSize, sort } = lib(); store(KEY, { prefs: usePrefs.getState(), thumbSize, sort }) }
usePrefs.subscribe(write)
useLibrary.subscribe((s, p) => { if (s.thumbSize !== p.thumbSize || s.sort !== p.sort) write() })

export const setPref = usePrefs.setState
export function togglePanels() { const { left, right } = usePrefs.getState(), show = !(left || right); setPref({ left: show, right: show }) }
