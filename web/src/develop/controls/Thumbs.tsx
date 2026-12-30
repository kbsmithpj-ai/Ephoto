/** Small renders of the current photo with something applied (presets, looks). Rendered in the worker, only while on screen. */
import { useEffect, useRef, useState } from 'react'
import { renderPool } from '../../services/renderPool'
import { useDevelop } from '../../state/develop'
import type { EditParams } from '../../types/edits'
import { cx } from '../../ui/kit'
import { pixelRatio, usePixelRatio } from '../../ui/pixels'
import { clamp } from '../geometry'
import { dev } from '../actions'

type Job = { key: string; make: (e: EditParams) => EditParams; done: (b: ImageBitmap) => void }
const cache = new Map<string, ImageBitmap>()
/** long edge of a thumb in pixels: more when everything is made bigger */
const longFor = (ratio: number) => Math.round(120 * clamp(ratio, 2, 4))
let queue: Job[] = [], running = false, ctl = new AbortController()

/** changes when thumbs should be redrawn: a new photo, or new geometry */
const base = { id: '', edit: null as EditParams | null, rev: 0 /** how many photos so far: never show one photo's thumbs under another */, photo: 0 }
const listeners = new Set<() => void>()
let settle: ReturnType<typeof setTimeout> | undefined
function refresh() {
  const { photoId, edit, info } = dev()
  if (!photoId || !info) return
  if (base.id === photoId && base.edit === edit) return
  if (base.id !== photoId) base.photo++
  base.id = photoId; base.edit = edit; base.rev++
  for (const b of cache.values()) b.close()
  cache.clear(); queue = []; ctl.abort(); ctl = new AbortController()
  listeners.forEach((f) => f())
}
useDevelop.subscribe((s, p) => {
  if (s.photoId !== p.photoId || s.info !== p.info) { clearTimeout(settle); refresh() }
  // follow committed edits once the user pauses
  else if (s.index !== p.index) { clearTimeout(settle); settle = setTimeout(refresh, 1500) }
})

async function pump() {
  if (running) return
  running = true
  await new Promise((r) => setTimeout(r, 30))
  while (queue.length && base.edit) {
    const batch = queue.splice(0, 6), { signal } = ctl, rev = base.rev
    // heals and masks cost far more than they show at this size
    const from: EditParams = { ...base.edit, heals: [], masks: [] }
    try {
      const out = await renderPool.previews(base.id, batch.map((j) => { const e = j.make(from); return { ...e, heals: [], masks: [] } }), longFor(pixelRatio()), signal)
      if (rev === base.rev) out.forEach((b, i) => { cache.set(batch[i].key, b); batch[i].done(b) })
    } catch { if (!signal.aborted) break }
  }
  running = false
  if (queue.length) void pump()
}

export function EditThumb({ id, make, aspect = 1.5 }: { id: string; make: (e: EditParams) => EditParams; aspect?: number }) {
  const cv = useRef<HTMLCanvasElement>(null)
  const [rev, setRev] = useState(base.rev), [seen, setSeen] = useState(false), [drawn, setDrawn] = useState(-1), ready = drawn === base.photo
  const long = longFor(usePixelRatio()), key = `${id} ${long}`
  const mk = useRef(make); mk.current = make
  useEffect(() => { const f = () => setRev(base.rev); listeners.add(f); refresh(); f(); return () => void listeners.delete(f) }, [])
  useEffect(() => { const o = new IntersectionObserver((e) => setSeen(e[0].isIntersecting), { rootMargin: '120px' }); o.observe(cv.current!); return () => o.disconnect() }, [])
  useEffect(() => {
    if (!seen) return
    let live = true
    const draw = (b: ImageBitmap) => {
      const c = cv.current
      if (!live || !c) return
      const w = (c.width = long), h = (c.height = Math.round(long / aspect)), k = Math.max(w / b.width, h / b.height)
      // portraits crop towards the top, where faces are
      c.getContext('2d')!.drawImage(b, (w - b.width * k) / 2, Math.min(0, (h - b.height * k) * 0.35), b.width * k, b.height * k)
      setDrawn(base.photo)
    }
    const hit = cache.get(key), job: Job = { key, make: (e) => mk.current(e), done: draw }
    if (hit) draw(hit); else { queue.push(job); void pump() }
    return () => { live = false; queue = queue.filter((j) => j !== job) }
  }, [key, seen, rev, aspect])
  return <canvas ref={cv} className={cx('dv-thumb', ready && 'ready')} style={{ aspectRatio: String(aspect) }} />
}
