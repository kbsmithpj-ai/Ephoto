import { useMemo, useState } from 'react'
import { ChevronDown, Flag, Minus, SlidersHorizontal, X } from 'lucide-react'
import { FACET_OF, useLib, useLibrary } from '../state/library'
import { EMPTY_FILTER, type FilterState, type Flag as F } from '../types/models'
import { Button, IconButton, Select } from '../ui/kit'
import { counted, lookName, tally } from './format'
import { LabelDots, StarRow } from './marks'

/** how many parts of the filter are active: in the second row, and in all */
const moreCount = (f: FilterState) => [f.camera, f.lens, f.film, f.isoMin !== null || f.isoMax !== null, f.dateFrom || f.dateTo, f.keyword].filter(Boolean).length
export const filterCount = (f: FilterState) => moreCount(f) + [f.ratingMin > 0, f.flags.length, f.labels.length, f.edited !== null, f.text].filter(Boolean).length
const toggle = <T,>(a: T[], v: T) => (a.includes(v) ? a.filter((x) => x !== v) : [...a, v])
const ISO = [160, 200, 400, 800, 1600, 3200, 6400, 12800].map((i) => ({ value: String(i), label: `ISO ${i}` }))
/** the second row: a part of the filter, its name, and what its values are called */
const FACETS: [keyof typeof FACET_OF, string, ((id: string) => string)?][] = [['camera', 'Camera'], ['lens', 'Lens'], ['film', 'Film simulation', lookName], ['keyword', 'Keyword']]

export function FilterBar() {
  const { filter: f, setFilter: set, photos } = useLib('filter', 'setFilter', 'photos'), shown = useLibrary((s) => s.visible.length)
  const [more, setMore] = useState(() => moreCount(f) > 0)
  const n = filterCount(f), m = moreCount(f)
  const facets = useMemo(() => more && FACETS.map(([key, label, name = (s: string) => s]) => {
    const found = [...photos.values()].flatMap(FACET_OF[key]).filter((v): v is string => !!v)
    const options = [...tally(found)].sort((a, b) => name(a[0]).localeCompare(name(b[0]))).map(([value, n]) => ({ value, label: `${name(value)}  (${n})` }))
    return { key, label, options: [{ value: '', label: `Any ${label.toLowerCase()}` }, ...options] }
  }), [photos, more])
  const flagBtn = (v: F, label: string, icon: React.ReactNode) => <IconButton label={label} active={f.flags.includes(v)} onClick={() => set({ flags: toggle(f.flags, v) })}>{icon}</IconButton>
  const iso = (key: 'isoMin' | 'isoMax', label: string, none: string) => <Select label={label} value={String(f[key] ?? '')} onChange={(v) => set({ [key]: v ? +v : null })} options={[{ value: '', label: none }, ...ISO]} />
  const date = (key: 'dateFrom' | 'dateTo', label: string, limit: { min?: string; max?: string }) => <input type="date" className="sel" aria-label={label} title={label} value={f[key] ?? ''} {...limit} onChange={(e) => set({ [key]: e.target.value || null })} />
  return <div className="filter" role="search" aria-label="Filter photos">
    <div className="filter-row">
      <StarRow rating={f.ratingMin} label="Minimum rating" clear="Any rating" name={(k) => `${k} stars or more`} tip={(k) => `${counted(k, 'star')} or more`} size={14} pressed onPick={(ratingMin) => set({ ratingMin })} />
      <span className="grp">{flagBtn('pick', 'Show picks', <Flag size={14} fill={f.flags.includes('pick') ? 'currentColor' : 'none'} />)}{flagBtn(null, 'Show unflagged', <Minus size={14} />)}{flagBtn('reject', 'Show rejects', <X size={15} />)}</span>
      <LabelDots value={f.labels} onPick={(l) => set({ labels: toggle(f.labels, l) })} />
      <IconButton label={f.edited === true ? 'Showing edited. Click for unedited' : f.edited === false ? 'Showing unedited. Click for all' : 'Show edited only'} active={f.edited !== null} className={f.edited === false ? 'neg' : ''} onClick={() => set({ edited: f.edited === null ? true : f.edited ? false : null })}><SlidersHorizontal size={14} /></IconButton>
      <button type="button" className={`linkish${m ? ' on' : ''}`} aria-expanded={more} onClick={() => setMore(!more)}>{m ? counted(m, 'more filter') : 'More filters'}<ChevronDown size={13} style={{ transform: more ? 'rotate(180deg)' : undefined }} /></button>
      <span className="sp" />
      {n > 0 && <><span className="count num">{counted(shown, 'match', 'matches')}</span><Button size="sm" variant="ghost" onClick={() => set(EMPTY_FILTER)}>Clear filter</Button></>}
    </div>
    {facets && <div className="filter-row two">
      {facets.map(({ key, label, options }) => (key !== 'keyword' || options.length > 1) && <Select key={key} label={label} value={f[key] ?? ''} onChange={(v) => set({ [key]: v || null })} options={options} />)}
      <span className="rng">{iso('isoMin', 'Lowest ISO', 'ISO from')}<i>to</i>{iso('isoMax', 'Highest ISO', 'any')}</span>
      <span className="rng">{date('dateFrom', 'Taken from', { max: f.dateTo ?? undefined })}<i>to</i>{date('dateTo', 'Taken until', { min: f.dateFrom ?? undefined })}</span>
    </div>}
  </div>
}
