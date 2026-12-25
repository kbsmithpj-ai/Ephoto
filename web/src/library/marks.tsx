import { Flag as FlagIcon, Star, X } from 'lucide-react'
import type { ReactNode } from 'react'
import type { ColorLabel, Photo } from '../types/models'
import { cx } from '../ui/kit'
import * as act from './actions'
import { capital } from './format'

export const LABELS: Exclude<ColorLabel, null>[] = ['red', 'yellow', 'green', 'blue', 'purple']
/** 6 to 9; purple has no key */
export const labelKey = (l: ColorLabel) => '6789'[LABELS.indexOf(l!)] ?? ''

/** five stars; the one that is the rating takes it away again: `clear` says so. `name` says what the others do, `tip` when there is more to tell. */
export function StarRow({ rating, label, clear, name, tip = name, size, pressed, onPick, ...button }: { rating: number; label: string; clear: string; name(n: number): string; tip?(n: number): string; size: number; /** the button tells that it is the rating */ pressed?: boolean; onPick(n: number, e: React.MouseEvent): void; tabIndex?: number }) {
  return <span className="stars" role="group" aria-label={label}>
    {[1, 2, 3, 4, 5].map((n) => { const now = n === rating, on = n <= rating; return (
      <button type="button" key={n} {...button} aria-label={now ? clear : name(n)} aria-pressed={pressed && now} title={now ? clear : tip(n)} className={on ? 'on' : ''} onClick={(e) => onPick(now ? 0 : n, e)}><Star size={size} fill={on ? 'currentColor' : 'none'} strokeWidth={1.8} /></button>) })}
  </span>
}
export function Stars({ photo, ids = [photo.id], tab = -1, size = 13 }: { photo: Pick<Photo, 'id' | 'rating'>; ids?: string[]; tab?: number; size?: number }) {
  return <StarRow rating={photo.rating} label={`${photo.rating} of 5 stars`} clear="Remove rating" name={(n) => `Rate ${n}`} tip={(n) => `Rate ${n}  (${n})`} size={size} tabIndex={tab} onPick={(n, e) => { e.stopPropagation(); act.rate(n, ids) }} />
}
export function FlagButtons({ photo, ids = [photo.id], tab = -1, size = 14 }: { photo: Pick<Photo, 'id' | 'flag'>; ids?: string[]; tab?: number; size?: number }) {
  const button = (flag: 'pick' | 'reject', cls: string, name: string, icon: (on: boolean) => ReactNode) => { const on = photo.flag === flag; return (
    <button type="button" tabIndex={tab} className={cx('mk', cls, on && 'on')} aria-pressed={on} aria-label={name} title={`${name}  (${flag === 'pick' ? 'P' : 'X'})`} onClick={(e) => { e.stopPropagation(); act.flag(flag, ids) }}>{icon(on)}</button>) }
  return <>{button('pick', 'pick', 'Pick', (on) => <FlagIcon size={size} fill={on ? 'currentColor' : 'none'} />)}{button('reject', 'rej', 'Reject', (on) => <X size={size + 1} strokeWidth={on ? 3 : 2} />)}</>
}
export function LabelDots({ value, onPick }: { value: ColorLabel[]; onPick(l: ColorLabel): void }) {
  return <span className="dots" role="group" aria-label="Color label">{LABELS.map((l) => <button type="button" key={l} tabIndex={0} aria-label={`${capital(l)} label`} aria-pressed={value.includes(l)} title={`${capital(l)} label${labelKey(l) && `  (${labelKey(l)})`}`} className={value.includes(l) ? 'on' : ''} style={{ ['--c' as any]: `var(--label-${l})` }}
    onClick={(e) => { e.stopPropagation(); onPick(l) }} />)}</span>
}
/** flag, rating and label side by side: of one photo, or what the photos in `ids` have in common */
export function Marks({ photo, ids = [photo.id], size }: { photo: Pick<Photo, 'id' | 'flag' | 'rating' | 'label'>; ids?: string[]; size?: number }) {
  const p = { photo, ids, size, tab: 0 }
  return <><FlagButtons {...p} /><Stars {...p} /><LabelDots value={[photo.label]} onPick={(l) => act.label(l, ids)} /></>
}
