import { memo, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { Photo } from '../types/models'

type P = Pick<Photo, 'id' | 'thumbRev'>
/** smallest server size that stays sharp at this many CSS pixels */
export const thumbSizeFor = (cssLongEdge: number): 256 | 512 | 1600 => { const px = cssLongEdge * Math.min(devicePixelRatio || 1, 2); return px <= 280 ? 256 : px <= 760 ? 512 : 1600 }

/**
 * Catalog thumbnail. When the photo is re-rendered or a bigger size is needed, the old image stays up until the
 * new one is decoded, so edits never flash. Requests are dropped when a cell scrolls away before loading.
 */
export const Thumb = memo(function Thumb({ photo, size, alt = '' }: { photo: P; size: 256 | 512 | 1600; alt?: string }) {
  const want = api.thumbUrl(photo, size)
  const [shown, setShown] = useState({ id: photo.id, url: want })
  const [bad, setBad] = useState(false)
  const ref = useRef<HTMLImageElement>(null)
  if (shown.id !== photo.id) { setShown({ id: photo.id, url: want }); setBad(false) }
  useEffect(() => {
    if (shown.id !== photo.id || shown.url === want) return
    const im = new Image()
    let live = true
    im.src = want
    im.decode().then(() => { if (live) { setShown({ id: photo.id, url: want }); setBad(false) } }, () => {})
    return () => { live = false; if (!im.complete) im.src = '' }
  }, [want, photo.id, shown])
  useEffect(() => { const el = ref.current; return () => { if (el && !el.complete) el.removeAttribute('src') } }, [])
  if (bad) return <span className="thumb-bad">No preview</span>
  return <img ref={ref} className="thumb" src={shown.url} alt={alt} draggable={false} decoding="async" onError={() => setBad(true)} />
})
