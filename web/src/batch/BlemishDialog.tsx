import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import { Geometry } from '../engine/geometry'
import { addSpots } from '../recipes/steps'
import { Thumb } from '../library/Thumb'
import { stem } from '../library/format'
import { renderPool } from '../services/renderPool'
import { useLibrary } from '../state/library'
import type { EditParams } from '../types/edits'
import type { BlemishCandidate, PhotoInfo } from '../types/models'
import { Button, cx, Dialog, Progress, Segmented, Slider } from '../ui/kit'
import { currentEdit, nameOf, nPhotos, removeBlemishes, type BlemishChoice } from './run'
import './batch.css'

const LAST = 'ephoto.lastBlemish', STRIP = 12, LONG = 1400
const WHAT = { skin: 'Skin', dust: 'Sensor dust', all: 'Both' }
const HINT = { skin: 'Spots, pimples and small marks on skin.', dust: 'Soft dark spots the sensor leaves in skies and plain areas.', all: 'Skin marks, sensor dust and other small specks.' }

function last(): BlemishChoice {
  try { const v = JSON.parse(localStorage.getItem(LAST)!); if (v.scope in WHAT && v.sensitivity >= 0 && v.sensitivity <= 100) return { scope: v.scope, sensitivity: v.sensitivity } } catch { /* first time */ }
  return { scope: 'skin', sensitivity: 50 }
}

interface Look { edit: EditParams; info: PhotoInfo; /** everything there is to find; the sensitivity only filters */ spots: BlemishCandidate[] }
type Looks = Record<string, Look | { error: string }>

/** Search the photos in the strip, the one on show first. Results are kept per kind of blemish while the dialog is open. */
function useLooks(ids: string[], first: string, scope: BlemishChoice['scope']): Looks {
  const [all, setAll] = useState<Record<string, Looks>>({}), done = useRef(all), want = useRef(first)
  want.current = first
  useEffect(() => {
    const ac = new AbortController(), busy = new Set<string>()
    const put = (id: string, v: Looks[string]) => { done.current = { ...done.current, [scope]: { ...done.current[scope], [id]: v } }; setAll(done.current) }
    const lane = async () => {
      while (!ac.signal.aborted) {
        const id = [want.current, ...ids].find((i) => !done.current[scope]?.[i] && !busy.has(i))
        if (!id) return
        busy.add(id)
        try {
          const [edit, info, found] = await Promise.all([currentEdit(id), api.info(id, ac.signal), api.detectBlemishes(id, { scope, sensitivity: 100 }, ac.signal)])
          if (!ac.signal.aborted) put(id, { edit, info, spots: found.spots })
        } catch (e) { if (!ac.signal.aborted) put(id, { error: (e as Error).message }) }
      }
    }
    void lane(); void lane()
    return () => ac.abort()
  }, [ids, scope])
  return all[scope] ?? {}
}

/** the edit with the spots this sensitivity finds: the same step the batch run uses */
const healed = (l: Look, sensitivity: number) => addSpots(l.edit, l.spots.filter((s) => s.minSensitivity <= sensitivity), l.info)

/** One photo, large: what was found, or how it looks without it. */
function Big({ id, look, sensitivity, view }: { id: string; look: Looks[string] | undefined; sensitivity: number; view: 'found' | 'after' }) {
  const photo = useLibrary((s) => s.photos.get(id)), canvas = useRef<HTMLCanvasElement>(null)
  const ok = look && 'edit' in look ? look : null
  const next = useMemo(() => ok && healed(ok, sensitivity), [ok, sensitivity])
  const geo = useMemo(() => ok && new Geometry(ok.info.width, ok.info.height, ok.edit, ok.info.lens), [ok])
  const [drawn, setDrawn] = useState(''), [failed, setFailed] = useState(false)
  const sig = `${id}/${view}`, edit = view === 'after' ? next : ok?.edit
  useEffect(() => {
    if (!edit) return
    const ac = new AbortController()
    setFailed(false)
    const t = setTimeout(async () => {
      try {
        const [bmp] = await renderPool.previews(id, [edit], LONG, ac.signal), c = canvas.current
        if (ac.signal.aborted || !c) return void bmp?.close()
        c.width = bmp.width; c.height = bmp.height
        c.getContext('2d')!.drawImage(bmp, 0, 0); bmp.close(); setDrawn(sig)
      } catch { if (!ac.signal.aborted) setFailed(true) }
    }, view === 'after' ? 200 : 0)
    return () => { ac.abort(); clearTimeout(t) }
  }, [id, edit])
  if (!photo) return null
  const marks = ok && geo && next && view === 'found' ? next.heals.slice(ok.edit.heals.length).flatMap((h) => {
    if (h.shape.type !== 'spot') return []
    const p = geo.sourceToOut(h.shape.x, h.shape.y)
    return p && p[0] >= 0 && p[1] >= 0 && p[0] <= geo.outW && p[1] <= geo.outH ? [{ id: h.id, p, r: h.shape.r * Math.max(ok.info.width, ok.info.height) }] : []
  }) : []
  const least = geo ? Math.max(geo.outW, geo.outH) * 0.006 : 0
  const say = look && 'error' in look ? look.error : failed ? 'No preview of this photo right now. It will still be cleaned.' : ''
  return <div className="bl-big" style={{ '--a': geo ? geo.outW / geo.outH : photo.aspect || 1.5 } as React.CSSProperties}>
    <Thumb photo={photo} long={700} /><canvas ref={canvas} className={cx(drawn.startsWith(id + '/') && 'on')} role="img" aria-label={`${photo.fileName}, ${view === 'after' ? 'cleaned' : 'with the blemishes that were found circled'}`} />
    {geo && <svg viewBox={`0 0 ${geo.outW} ${geo.outH}`} aria-hidden>{marks.map((m) => <g key={m.id}><circle className="ring" cx={m.p[0]} cy={m.p[1]} r={Math.max(m.r * 1.3, least)} /><circle cx={m.p[0]} cy={m.p[1]} r={Math.max(m.r * 1.3, least)} /></g>)}</svg>}
    {say ? <p>{say}</p> : (!ok || (drawn !== sig && !failed)) && <div className="bl-wait"><Progress value={null} label={ok ? 'Drawing' : 'Searching'} /></div>}
  </div>
}

/**
 * Remove blemishes from a group of photos in one go. The first photos are searched as a sample to judge the
 * sensitivity by; Remove can be pressed at any moment and searches all of them in the background.
 */
export function BlemishDialog({ ids, start, onClose }: { ids: string[]; start?: BlemishChoice; onClose(): void }) {
  const [opt, setOpt] = useState<BlemishChoice>(() => start ?? last()), [view, setView] = useState<'found' | 'after'>('found')
  const active = useLibrary.getState().activeId
  // the highlighted photo leads, so it is always part of the sample
  const strip = useMemo(() => (active && ids.includes(active) ? [active, ...ids.filter((i) => i !== active)] : ids).slice(0, STRIP), [ids])
  const [on, setOn] = useState(strip[0]), looks = useLooks(strip, on, opt.scope)
  const count = useMemo(() => Object.fromEntries(strip.map((id) => { const l = looks[id]; return [id, !l ? null : 'error' in l ? -1 : healed(l, opt.sensitivity).heals.length - l.edit.heals.length] })), [looks, opt.sensitivity])
  const known = strip.flatMap((id) => (count[id] !== null && count[id]! >= 0 ? [count[id]!] : [])), sum = known.reduce((a, b) => a + b, 0), here = count[on]
  const set = (p: Partial<BlemishChoice>) => setOpt((o) => ({ ...o, ...p }))
  const go = () => { localStorage.setItem(LAST, JSON.stringify(opt)); onClose(); void removeBlemishes(ids, opt) }
  const spots = (n: number) => `${n} ${n === 1 ? 'spot' : 'spots'}`
  return <Dialog title={`Remove blemishes from ${ids.length === 1 ? nameOf(ids[0]) : nPhotos(ids.length)}`} onClose={onClose} width={1040} action={<Button variant="primary" onClick={go}>{ids.length === 1 ? 'Remove blemishes' : `Remove from ${nPhotos(ids.length)}`}</Button>}>
    <div className="bl">
      <div className="bl-l">
        <Segmented label="What to remove" value={opt.scope} options={WHAT} onChange={(scope) => set({ scope })} />
        <p className="hint0">{HINT[opt.scope]}</p>
        <Slider label="Sensitivity" value={opt.sensitivity} min={0} max={100} defaultValue={50} onChange={(sensitivity) => set({ sensitivity })} />
        <p className="hint0">Lower takes only the obvious ones and leaves freckles alone. Higher takes faint ones too.</p>
        <p className="bl-n" aria-live="polite">{known.length < strip.length && !strip.some((id) => count[id] === -1) ? `Searching, ${known.length} of ${strip.length}` : strip.length === 1 ? `${spots(sum)} found` : `${spots(sum)} found in ${known.filter(Boolean).length} of ${ids.length > strip.length ? `the first ${strip.length}` : strip.length} photos`}</p>
        <p className="hint0">Earlier edits and heals stay. You can undo it for all photos at once, or open one in Develop and delete a single heal.</p>
      </div>
      <div className="bl-r">
        <div className="bl-h"><b>{nameOf(on)}</b><span className="num">{here === null ? 'Searching' : here < 0 ? '' : here ? spots(here) : 'Nothing found'}</span>
          <Segmented<'found' | 'after'> label="Preview" value={view} options={{ found: 'Found', after: 'Cleaned' }} onChange={setView} /></div>
        <Big key={on} id={on} look={looks[on]} sensitivity={opt.sensitivity} view={view} />
        {strip.length > 1 && <div className="bl-strip" role="group" aria-label="Photos to preview">{strip.map((id) => { const p = useLibrary.getState().photos.get(id); return p && <button type="button" key={id} className={cx(id === on && 'on')} aria-pressed={id === on} aria-label={`${stem(p.fileName)}${count[id] === null || count[id]! < 0 ? '' : `, ${spots(count[id]!)}`}`} onClick={() => setOn(id)}>
          <Thumb photo={p} long={90} /><i className="num">{count[id] === null ? '…' : count[id]! < 0 ? '!' : count[id]}</i></button> })}</div>}
      </div>
    </div>
  </Dialog>
}
