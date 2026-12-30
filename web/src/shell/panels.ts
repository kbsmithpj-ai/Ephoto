/** Which side panels show. With room for only one (a small window, or everything made bigger) they take turns; what was open side by side comes back with the room. */
import { useSyncExternalStore } from 'react'
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { onResize } from '../ui/pixels'
import { store as keep, stored } from '../ui/stored'

export type Side = 'left' | 'right'
type Open = Record<Side, boolean>
/** `one` = a side panel and the photos fit next to each other, `none` = a panel would leave too little */
const room = () => (innerWidth >= 960 ? 'both' : innerWidth >= 700 ? 'one' : 'none')
export const useRoom = () => useSyncExternalStore(onResize, room)

/** `key` = where the turn is remembered, `first` = the panel to show while there is room for one and nobody has chosen yet */
export function sidePanels<T extends Open>(store: UseBoundStore<StoreApi<T>>, key: string, first: (r: 'one' | 'none') => Side | null) {
  const useTurn = create<{ side?: Side | null; last: Side }>(() => ({ last: first('one') ?? 'left', ...stored(key, {}) }))
  useTurn.subscribe((t) => keep(key, t))
  const of = (s: Open, side: Side | null | undefined): Open => {
    const r = room()
    if (r === 'both') return { left: s.left, right: s.right }
    const now = side === undefined ? first(r) : side
    return { left: now === 'left', right: now === 'right' }
  }
  const shown = () => of(store.getState(), useTurn.getState().side)
  const put = (o: Open) => {
    if (room() === 'both') return store.setState(o as Partial<T>)
    const side = o.left ? 'left' : o.right ? 'right' : null
    useTurn.setState(side ? { side, last: side } : { side })
  }
  return {
    use: () => { const left = store((s) => s.left), right = store((s) => s.right), side = useTurn((s) => s.side); useRoom(); return of({ left, right }, side) },
    toggle(side: Side) { const now = shown(); put(room() === 'both' ? { ...now, [side]: !now[side] } : { left: false, right: false, [side]: !now[side] }) },
    show(side: Side) { put(room() === 'both' ? { ...shown(), [side]: true } : { left: false, right: false, [side]: true }) },
    /** hide what shows, or bring it back */
    toggleAll() {
      const now = shown(), hide = now.left || now.right
      if (hide && room() !== 'both') useTurn.setState({ last: now.left ? 'left' : 'right' })
      put(hide ? { left: false, right: false } : room() === 'both' ? { left: true, right: true } : { left: false, right: false, [useTurn.getState().last]: true })
    },
  }
}
