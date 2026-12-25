import { Flag as FlagIcon, Star, X } from 'lucide-react'
import type { ReactNode } from 'react'
import type { ColorLabel, Photo } from '../types/models'
import { cx } from '../ui/kit'
import * as act from './actions'

export const LABELS: Exclude<ColorLabel, null>[] = ['red', 'yellow', 'green', 'blue', 'purple']
/** 6 to 9; purple has no key */
export const labelKey = (l: ColorLabel) => ({ red: '6', yellow: '7', green: '8', blue: '9', purple: '' })[l!]
export const labelName = (s: string) => s[0].toUpperCase() + s.slice(1)

/** five stars; clicking the current rating clears it */
export function Stars({ photo, ids, always, size = 13 }: { photo: Pick<Photo, 'id' | 'rating'>; ids?: string[]; always?: boolean; size?: number }) {
  return <span className={`stars${always ? ' always' : ''}`} role="group" aria-label={`${photo.rating} of 5 stars`}>
    {[1, 2, 3, 4, 5].map((n) => <button type="button" key={n} tabIndex={always ? 0 : -1} aria-label={n === photo.rating ? 'Remove rating' : `Rate ${n}`} title={n === photo.rating ? 'Remove rating' : `Rate ${n}  (${n})`} className={n <= photo.rating ? 'on' : ''}
      onClick={(e) => { e.stopPropagation(); act.rate(n === photo.rating ? 0 : n, ids ?? [photo.id]) }}><Star size={size} fill={n <= photo.rating ? 'currentColor' : 'none'} strokeWidth={1.8} /></button>)}
  </span>
}
export function FlagButtons({ photo, ids, tab = -1, size = 14 }: { photo: Pick<Photo, 'id' | 'flag'>; ids?: string[]; tab?: number; size?: number }) {
  const button = (flag: 'pick' | 'reject', cls: string, name: string, icon: (on: boolean) => ReactNode) => { const on = photo.flag === flag; return (
    <button type="button" tabIndex={tab} className={cx('mk', cls, on && 'on')} aria-pressed={on} aria-label={name} title={`${name}  (${flag === 'pick' ? 'P' : 'X'})`} onClick={(e) => { e.stopPropagation(); act.flag(flag, ids ?? [photo.id]) }}>{icon(on)}</button>) }
  return <>{button('pick', 'pick', 'Pick', (on) => <FlagIcon size={size} fill={on ? 'currentColor' : 'none'} />)}{button('reject', 'rej', 'Reject', (on) => <X size={size + 1} strokeWidth={on ? 3 : 2} />)}</>
}
export function LabelDots({ value, onPick }: { value: ColorLabel[]; onPick(l: ColorLabel): void }) {
  return <span className="dots" role="group" aria-label="Color label">{LABELS.map((l) => <button type="button" key={l} tabIndex={0} aria-label={`${labelName(l)} label`} aria-pressed={value.includes(l)} title={`${labelName(l)} label${labelKey(l) && `  (${labelKey(l)})`}`} className={value.includes(l) ? 'on' : ''} style={{ ['--c' as any]: `var(--label-${l})` }}
    onClick={(e) => { e.stopPropagation(); onPick(l) }} />)}</span>
}
