import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUp, Camera, Check, Download, Folder, HardDrive, House, Image, Images, Monitor } from 'lucide-react'
import { api } from '../api/client'
import type { FsListing } from '../types/models'
import { nPhotos } from '../batch/run'
import { baseName } from '../library/format'
import { Button, cx, Dialog, IconButton, Progress } from '../ui/kit'

const ICON = { camera: Camera, home: House, pictures: Images, desktop: Monitor, downloads: Download, volume: HardDrive }
export type Place = FsListing['places'][number]
/** camera cards first, then the usual photo folders */
const ORDER: Record<Place['kind'], number> = { camera: 0, pictures: 1, desktop: 2, downloads: 3, home: 4, volume: 5 }
export const sortPlaces = (p: Place[]) => [...p].sort((a, b) => ORDER[a.kind] - ORDER[b.kind])
export const joinPath = (dir: string, name: string) => { const s = dir.includes('\\') ? '\\' : '/'; return dir.endsWith(s) ? dir + name : dir + s + name }

/** photos in the folders of a listing, not in the folder itself */
export const photosInside = (l: FsListing) => l.entries.reduce((n, e) => n + (e.isDir ? e.photoCount : 0), 0)

/** Folder listing with places. Reports each listing; optionally lets individual photos be ticked. */
export function FolderBrowser({ initial, onListing, picked, onPicked, compact }: { initial?: string | null; onListing(l: FsListing): void; picked?: Set<string>; onPicked?(s: Set<string>): void; compact?: boolean }) {
  const [l, setL] = useState<FsListing | null>(null), [err, setErr] = useState<string | null>(null), [busy, setBusy] = useState(false), [typed, setTyped] = useState('')
  const seq = useRef(0), list = useRef<HTMLDivElement>(null), lastTick = useRef<number | null>(null)
  /** first: the folder it opens on, where photos may still be ticked from before */
  const go = useCallback(async (path: string, first?: boolean) => {
    const n = ++seq.current
    setBusy(true); setErr(null)
    try {
      const r = await api.fs(path)
      if (n !== seq.current) return
      setL(r); setTyped(r.path); onListing(r); lastTick.current = null; if (!first) onPicked?.(new Set()); list.current?.scrollTo(0, 0)
    } catch (e) { if (n === seq.current) setErr((e as Error).message) } finally { if (n === seq.current) setBusy(false) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    let live = true
    void (async () => {
      if (initial) return go(initial, true)
      // open on the card when there is one, else on Pictures
      try { const home = await api.fs(''); if (!live) return; const best = sortPlaces(home.places)[0]; await go(best && best.kind !== 'home' ? best.path : home.path, true) } catch (e) { if (live) setErr((e as Error).message) }
    })()
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const entries = l?.entries ?? [], dirs = entries.filter((e) => e.isDir), files = entries.filter((e) => !e.isDir)
  const nothing = !entries.length ? 'This folder is empty.' : !picked && !dirs.length && 'No folders inside this one.'
  const tick = (i: number, shift: boolean) => {
    if (!picked || !onPicked) return
    const s = new Set(picked), p = files[i].path, on = !s.has(p), from = shift && lastTick.current !== null ? lastTick.current : i
    for (let k = Math.min(from, i); k <= Math.max(from, i); k++) on ? s.add(files[k].path) : s.delete(files[k].path)
    lastTick.current = i; onPicked(s)
  }
  return <div className={cx('fb', compact && 'compact')}>
    <nav aria-label="Places">{sortPlaces(l?.places ?? []).map((p) => { const I = ICON[p.kind]; return <button type="button" key={p.path} className={l && l.path === p.path ? 'on' : ''} title={p.path} onClick={() => void go(p.path)}><I size={15} /><span>{p.name}</span>{p.kind === 'camera' && <em>Card</em>}</button> })}</nav>
    <div className="fb-main">
      <div className="fb-path"><IconButton label="Up one folder" disabled={!l?.parent} onClick={() => l?.parent && void go(l.parent)}><ArrowUp size={15} /></IconButton>
        <input type="text" aria-label="Folder path" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void go(typed) } }} /></div>
      <div className="fb-busy">{busy && <Progress value={null} label="Reading folder" />}</div>
      {err && <p className="fb-err" role="alert">{err}</p>}
      <div className="fb-list" ref={list}>
        {dirs.map((e) => <button type="button" key={e.path} onClick={() => void go(e.path)}><Folder size={15} /><span>{e.name}</span>{e.photoCount > 0 && <em className="num">{nPhotos(e.photoCount)}</em>}</button>)}
        {picked && files.map((e, i) => <button type="button" key={e.path} role="checkbox" aria-checked={picked.has(e.path)} className={cx('file', picked.has(e.path) && 'on')} onClick={(ev) => tick(i, ev.shiftKey)}>{picked.has(e.path) ? <Check size={15} /> : <Image size={15} />}<span>{e.name}</span></button>)}
        {l && !err && nothing && <p className="hint">{nothing}</p>}
      </div>
    </div>
  </div>
}

/** a dialog of its own to pick one folder; `verb` starts the button: Export to, Copy to */
export function ChooseFolder({ title, verb, initial, onPick, onClose }: { title: string; verb: string; initial?: string; onPick(path: string): void; onClose(): void }) {
  const [l, setL] = useState<FsListing | null>(null)
  // the dialog that asked opens anew: give Enter its main button, not the close button that showModal() lands on
  useEffect(() => () => { setTimeout(() => document.querySelector<HTMLElement>('dialog[open] footer .btn-primary:not(:disabled)')?.focus()) }, [])
  return <Dialog title={title} onClose={onClose} width={680} cancel="Back" action={<Button variant="primary" disabled={!l} onClick={() => { onPick(l!.path); onClose() }}>{l ? `${verb} ${baseName(l.path)}` : 'Choose'}</Button>}>
    <FolderBrowser compact initial={initial} onListing={setL} /></Dialog>
}
