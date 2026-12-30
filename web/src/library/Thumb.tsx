import { memo, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { Photo } from '../types/models'
import { usePixelRatio } from '../ui/pixels'

/** smallest server size that stays sharp at this many CSS pixels */
const useThumbSize = (cssLongEdge: number): 256 | 512 | 1600 => { const px = cssLongEdge * Math.min(usePixelRatio(), 4); return px <= 280 ? 256 : px <= 760 ? 512 : 1600 }

/** decodes a picture off screen; returns a function that drops the request */
export function preload(url: string, done: () => void, failed?: () => void) {
  const im = new Image()
  let live = true
  im.src = url
  im.decode().then(() => live && done(), () => live && failed?.())
  return () => { live = false; if (!im.complete) im.src = '' }
}

/**
 * Catalog thumbnail. When the photo is re-rendered or a bigger size is needed, the old image stays up until the
 * new one is decoded, so edits never flash. Requests are dropped when a cell scrolls away before loading.
 */
export const Thumb = memo(function Thumb({ photo, long }: { photo: Pick<Photo, 'id' | 'thumbRev'>; /** long edge on screen, CSS pixels */ long: number }) {
  const want = api.thumbUrl(photo, useThumbSize(long))
  const [shown, setShown] = useState({ id: photo.id, url: want }), [bad, setBad] = useState(false)
  const show = () => { setShown({ id: photo.id, url: want }); setBad(false) }
  const ref = useRef<HTMLImageElement>(null)
  if (shown.id !== photo.id) show()
  useEffect(() => {
    if (shown.id === photo.id && shown.url !== want) return preload(want, show)
  }, [want, photo.id, shown])
  useEffect(() => { const el = ref.current; return () => { if (el && !el.complete) el.removeAttribute('src') } }, [])
  if (bad) return <span className="thumb-bad">No preview</span>
  return <img ref={ref} className="thumb" src={shown.url} alt="" draggable={false} decoding="async" onError={() => setBad(true)} />
})
