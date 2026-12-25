/** How this window looks. Kept in localStorage: it belongs to the screen, not to the catalog. */
import { create } from 'zustand'
import { useLibrary, type SortKey } from '../state/library'

export interface Prefs {
  grid: 'justified' | 'uniform'
  left: boolean; right: boolean; filterBar: boolean
  loupeInfo: boolean
}
const KEY = 'ephoto.ui'
const DEFAULTS: Prefs = { grid: 'justified', left: true, right: true, filterBar: true, loupeInfo: true }
const read = (): any => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}') } catch { return {} } }

const saved = read()
export const usePrefs = create<Prefs>(() => ({ ...DEFAULTS, ...saved.prefs }))
if (saved.thumbSize) useLibrary.setState({ thumbSize: saved.thumbSize })
if (saved.sort) useLibrary.setState({ sort: saved.sort as { key: SortKey; desc: boolean } })

const write = () => { const { thumbSize, sort } = useLibrary.getState(); try { localStorage.setItem(KEY, JSON.stringify({ prefs: usePrefs.getState(), thumbSize, sort })) } catch { /* private window */ } }
usePrefs.subscribe(write)
useLibrary.subscribe((s, p) => { if (s.thumbSize !== p.thumbSize || s.sort !== p.sort) write() })

export const setPref = (p: Partial<Prefs>) => usePrefs.setState(p)
export function togglePanels() { const { left, right } = usePrefs.getState(); const show = !(left || right); setPref({ left: show, right: show }) }
