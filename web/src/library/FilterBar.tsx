import { useMemo, useState } from 'react'
import { ChevronDown, Flag, Minus, SlidersHorizontal, Star, X } from 'lucide-react'
import { useLib, useLibrary } from '../state/library'
import { EMPTY_FILTER, type FilterState, type Flag as F, type Photo } from '../types/models'
import { Button, IconButton, Select } from '../ui/kit'
import { lookName } from './format'
import { LabelDots } from './marks'

/** how many parts of the filter are active: in the second row, and in all */
const moreCount = (f: FilterState) => [f.camera, f.lens, f.film, f.isoMin !== null || f.isoMax !== null, f.dateFrom || f.dateTo, f.keyword].filter(Boolean).length
export const filterCount = (f: FilterState) => moreCount(f) + [f.ratingMin > 0, f.flags.length, f.labels.length, f.edited !== null, f.text].filter(Boolean).length
const toggle = <T,>(a: T[], v: T) => (a.includes(v) ? a.filter((x) => x !== v) : [...a, v])
const ISO = [160, 200, 400, 800, 1600, 3200, 6400, 12800].map((i) => ({ value: String(i), label: `ISO ${i}` }))
/** the second row: a part of the filter, its name, and what the photos have */
const FACETS: ['camera' | 'lens' | 'film' | 'keyword', string, (p: Photo) => (string | null)[], ((id: string) => string)?][] = [
  ['camera', 'Camera', (p) => [p.camera]], ['lens', 'Lens', (p) => [p.lens]], ['film', 'Film simulation', (p) => [p.filmSimulation], lookName], ['keyword', 'Keyword', (p) => p.keywords],
]

export function FilterBar() {
  const { filter: f, setFilter: set, photos } = useLib('filter', 'setFilter', 'photos'), shown = useLibrary((s) => s.visible.length)
  const [more, setMore] = useState(() => moreCount(f) > 0)
  const n = filterCount(f), m = moreCount(f)
  const facets = useMemo(() => more && FACETS.map(([key, label, of, name = (s: string) => s]) => {
    const found = new Map<string, number>()
    for (const p of photos.values()) for (const k of of(p)) if (k) found.set(k, (found.get(k) ?? 0) + 1)
    const options = [...found].sort((a, b) => name(a[0]).localeCompare(name(b[0]))).map(([value, n]) => ({ value, label: `${name(value)}  (${n})` }))
    return { key, label, options: [{ value: '', label: `Any ${label.toLowerCase()}` }, ...options] }
  }), [photos, more])
  const flagBtn = (v: F, label: string, icon: React.ReactNode, cls = '') => <IconButton label={label} active={f.flags.includes(v)} className={cls} onClick={() => set({ flags: toggle(f.flags, v) })}>{icon}</IconButton>
  return <div className="filter" role="search" aria-label="Filter photos">
    <div className="filter-row">
      <span className="stars always" role="group" aria-label="Minimum rating">{[1, 2, 3, 4, 5].map((k) => <button type="button" key={k} title={k === f.ratingMin ? 'Any rating' : `${k} ${k === 1 ? 'star' : 'stars'} or more`} aria-label={k === f.ratingMin ? 'Any rating' : `${k} stars or more`} aria-pressed={k === f.ratingMin} className={k <= f.ratingMin ? 'on' : ''} onClick={() => set({ ratingMin: k === f.ratingMin ? 0 : k })}><Star size={14} fill={k <= f.ratingMin ? 'currentColor' : 'none'} strokeWidth={1.8} /></button>)}</span>
      <span className="grp">{flagBtn('pick', 'Show picks', <Flag size={14} fill={f.flags.includes('pick') ? 'currentColor' : 'none'} />)}{flagBtn(null, 'Show unflagged', <Minus size={14} />)}{flagBtn('reject', 'Show rejects', <X size={15} />)}</span>
      <LabelDots value={f.labels} onPick={(l) => set({ labels: toggle(f.labels, l) })} />
      <IconButton label={f.edited === true ? 'Showing edited. Click for unedited' : f.edited === false ? 'Showing unedited. Click for all' : 'Show edited only'} active={f.edited !== null} className={f.edited === false ? 'neg' : ''} onClick={() => set({ edited: f.edited === null ? true : f.edited ? false : null })}><SlidersHorizontal size={14} /></IconButton>
      <button type="button" className={`linkish${m ? ' on' : ''}`} aria-expanded={more} onClick={() => setMore(!more)}>{m ? `${m} more ${m === 1 ? 'filter' : 'filters'}` : 'More filters'}<ChevronDown size={13} style={{ transform: more ? 'rotate(180deg)' : undefined }} /></button>
      <span className="sp" />
      {n > 0 && <><span className="count num">{shown.toLocaleString()} {shown === 1 ? 'match' : 'matches'}</span><Button size="sm" variant="ghost" onClick={() => set(EMPTY_FILTER)}>Clear filter</Button></>}
    </div>
    {facets && <div className="filter-row two">
      {facets.map(({ key, label, options }) => (key !== 'keyword' || options.length > 1) && <Select key={key} label={label} value={f[key] ?? ''} onChange={(v) => set({ [key]: v || null })} options={options} />)}
      <span className="rng"><Select label="Lowest ISO" value={String(f.isoMin ?? '')} onChange={(v) => set({ isoMin: v ? +v : null })} options={[{ value: '', label: 'ISO from' }, ...ISO]} /><i>to</i>
        <Select label="Highest ISO" value={String(f.isoMax ?? '')} onChange={(v) => set({ isoMax: v ? +v : null })} options={[{ value: '', label: 'any' }, ...ISO]} /></span>
      <span className="rng"><input type="date" className="sel" aria-label="Taken from" title="Taken from" value={f.dateFrom ?? ''} max={f.dateTo ?? undefined} onChange={(e) => set({ dateFrom: e.target.value || null })} /><i>to</i>
        <input type="date" className="sel" aria-label="Taken until" title="Taken until" value={f.dateTo ?? ''} min={f.dateFrom ?? undefined} onChange={(e) => set({ dateTo: e.target.value || null })} /></span>
    </div>}
  </div>
}
