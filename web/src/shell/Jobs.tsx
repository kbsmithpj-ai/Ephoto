import { useEffect, useRef, useState } from 'react'
import { Activity, Check, CircleAlert, X } from 'lucide-react'
import { fmtBytes } from '../library/format'
import { Button, IconButton, Progress } from '../ui/kit'
import { cancelJob, clearFinishedJobs, useSession, type UiJob } from './session'

function Row({ j }: { j: UiJob }) {
  const [more, setMore] = useState(false)
  const run = j.state === 'running', bad = j.state === 'error'
  return <li>
    <div className="job-h">{run ? null : bad || j.errors?.length ? <CircleAlert size={14} className="bad" /> : j.state === 'done' ? <Check size={14} className="ok" /> : <X size={14} />}<b title={j.title}>{j.title}</b>
      {run && j.total > 0 && <span className="num">{j.kind === 'model' ? `${fmtBytes(j.done)} of ${fmtBytes(j.total)}` : `${Math.floor(j.done).toLocaleString()} of ${j.total.toLocaleString()}`}</span>}
      {run && <IconButton label={`Cancel ${j.title}`} onClick={() => cancelJob(j)}><X size={14} /></IconButton>}</div>
    {run && <Progress value={j.total ? j.done / j.total : null} label={j.title} />}
    {j.message && <p className={run ? 'one' : ''}>{j.message}</p>}
    {!!j.errors?.length && <><button type="button" className="linkish" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Hide problems' : `Show ${j.errors.length} ${j.errors.length === 1 ? 'problem' : 'problems'}`}</button>
      {more && <ul className="errs">{j.errors.map((e, i) => <li key={i}><b>{e.name}</b> {e.message}</li>)}</ul>}</>}
    {!run && j.action && <Button size="sm" onClick={j.action.run}>{j.action.label}</Button>}
  </li>
}

export function Jobs() {
  const jobs = useSession((s) => s.jobs)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const out = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }
    addEventListener('pointerdown', out, true); addEventListener('keydown', esc, true)
    return () => { removeEventListener('pointerdown', out, true); removeEventListener('keydown', esc, true) }
  }, [open])
  if (!jobs.length) return null
  const run = jobs.filter((j) => j.state === 'running'), cur = run[0], bad = jobs.some((j) => j.state === 'error' || j.errors?.length)
  const f = run.length && run.every((j) => j.total) ? run.reduce((s, j) => s + j.done, 0) / run.reduce((s, j) => s + j.total, 0) : null
  return <div className="jobs" ref={ref}>
    <button type="button" className={`jobs-b${run.length ? ' run' : ''}`} aria-expanded={open} aria-haspopup="dialog" aria-label={run.length ? `${run.length} running` : 'Activity'} onClick={() => setOpen(!open)}>
      {cur ? <><span>{run.length > 1 ? `${run.length} tasks` : cur.title}</span><Progress value={f} /></> : <Activity size={16} className={bad ? 'bad' : ''} />}</button>
    {open && <div className="jobs-p" role="dialog" aria-label="Activity"><header><h3>Activity</h3>{run.length < jobs.length && <Button size="sm" variant="ghost" onClick={clearFinishedJobs}>Clear finished</Button>}</header><ul>{jobs.map((j) => <Row key={j.id} j={j} />)}</ul></div>}
  </div>
}
