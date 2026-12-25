import { Flag as FlagIcon, Star, X } from 'lucide-react'
import type { ColorLabel, Photo } from '../types/models'
import * as act from './actions'

export const LABELS: Exclude<ColorLabel, null>[] = ['red', 'yellow', 'green', 'blue', 'purple']
export const LABEL_KEYS: Record<string, string> = { red: '6', yellow: '7', green: '8', blue: '9', purple: '' }
const cap = (s: string) => s[0].toUpperCase() + s.slice(1)
export const labelName = cap

/** five stars; clicking the current rating clears it */
export function Stars({ photo, ids, always, size = 13 }: { photo: Pick<Photo, 'id' | 'rating'>; ids?: string[]; always?: boolean; size?: number }) {
  return <span className={`stars${always ? ' always' : ''}`} role="group" aria-label={`${photo.rating} of 5 stars`}>
    {[1, 2, 3, 4, 5].map((n) => <button type="button" key={n} tabIndex={always ? 0 : -1} aria-label={n === photo.rating ? 'Remove rating' : `Rate ${n}`} title={n === photo.rating ? 'Remove rating' : `Rate ${n}  (${n})`} className={n <= photo.rating ? 'on' : ''}
      onClick={(e) => { e.stopPropagation(); act.rate(n === photo.rating ? 0 : n, ids ?? [photo.id]) }}><Star size={size} fill={n <= photo.rating ? 'currentColor' : 'none'} strokeWidth={1.8} /></button>)}
  </span>
}
export function FlagButtons({ photo, ids, tab = -1, size = 14 }: { photo: Pick<Photo, 'id' | 'flag'>; ids?: string[]; tab?: number; size?: number }) {
  return <>
    <button type="button" tabIndex={tab} className={`mk pick${photo.flag === 'pick' ? ' on' : ''}`} aria-pressed={photo.flag === 'pick'} aria-label="Pick" title="Pick  (P)" onClick={(e) => { e.stopPropagation(); act.flag('pick', ids ?? [photo.id]) }}><FlagIcon size={size} fill={photo.flag === 'pick' ? 'currentColor' : 'none'} /></button>
    <button type="button" tabIndex={tab} className={`mk rej${photo.flag === 'reject' ? ' on' : ''}`} aria-pressed={photo.flag === 'reject'} aria-label="Reject" title="Reject  (X)" onClick={(e) => { e.stopPropagation(); act.flag('reject', ids ?? [photo.id]) }}><X size={size + 1} strokeWidth={photo.flag === 'reject' ? 3 : 2} /></button>
  </>
}
export function LabelDots({ value, ids, onPick, tab = 0 }: { value: ColorLabel[] ; ids?: string[]; onPick?(l: ColorLabel): void; tab?: number }) {
  return <span className="dots" role="group" aria-label="Color label">{LABELS.map((l) => <button type="button" key={l} tabIndex={tab} aria-label={`${cap(l)} label`} aria-pressed={value.includes(l)} title={`${cap(l)} label${LABEL_KEYS[l] ? `  (${LABEL_KEYS[l]})` : ''}`} className={value.includes(l) ? 'on' : ''} style={{ ['--c' as any]: `var(--label-${l})` }}
    onClick={(e) => { e.stopPropagation(); onPick ? onPick(l) : act.label(l, ids) }} />)}</span>
}
