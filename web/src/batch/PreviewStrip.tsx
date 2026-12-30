import { useEffect, useRef, useState, type ReactNode } from 'react'
import { renderPool } from '../services/renderPool'
import { useLibrary } from '../state/library'
import type { EditParams } from '../types/edits'
import type { Recipe } from '../types/models'
import { cx } from '../ui/kit'
import { Thumb } from '../library/Thumb'
import { stem } from '../library/format'
import { notShown, previewEdit } from './preview'

/** One photo with an edit it doesn't have yet, drawn while it is in sight. `sig` changes when `make` would answer differently. Hover or focus shows it before. */
export function Shot({ id, sig, make, onSeen, label, className, children }: { id: string; sig: string; /** null = not known yet */ make: (() => Promise<EditParams>) | null; onSeen?(v: boolean): void; label: string; className?: string; children?: ReactNode }) {
  const p = useLibrary((s) => s.photos.get(id)), canvas = useRef<HTMLCanvasElement>(null), box = useRef<HTMLElement>(null), drawn = useRef('')
  const [state, setState] = useState<'busy' | 'ok' | 'none'>('busy'), [a, setA] = useState(p?.aspect || 1.5)
  const [near, setNear] = useState(false), want = `${sig}:${p?.thumbRev}`
  useEffect(() => { const o = new IntersectionObserver(([x]) => setNear(x.isIntersecting), { rootMargin: '80px' }); if (box.current) o.observe(box.current); return () => o.disconnect() }, [])
  useEffect(() => {
    if (!p || !near || !make || drawn.current === want) return
    const ac = new AbortController()
    setState((s) => (s === 'ok' ? s : 'busy'))
    const t = setTimeout(async () => {
      try {
        const [bmp] = await renderPool.previews(id, [await make()], 420, ac.signal)
        if (ac.signal.aborted) return void bmp?.close()
        const c = canvas.current
        if (!bmp || !c) { onSeen?.(false); return setState('none') }
        c.width = bmp.width; c.height = bmp.height; setA(bmp.width / bmp.height)
        c.getContext('2d')!.drawImage(bmp, 0, 0); bmp.close(); drawn.current = want; setState('ok'); onSeen?.(true)
      } catch { if (!ac.signal.aborted) { setState('none'); onSeen?.(false) } }
    }, 140)
    return () => { ac.abort(); clearTimeout(t) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, want, near])
  if (!p) return null
  return <figure ref={box} className={cx('shot', state, className)} tabIndex={children ? undefined : 0} aria-label={`${p.fileName}, ${label}`}>
    <div style={{ aspectRatio: String(state === 'ok' ? a : p.aspect || 1.5) }}><Thumb photo={p} long={240} /><canvas ref={canvas} /><i>{state === 'ok' ? 'Before' : state === 'none' ? 'No preview' : ''}</i>{children}</div>
    <figcaption>{stem(p.fileName)}</figcaption></figure>
}

/** The recipe on the first few selected photos. Hover or focus one to see it before. */
export function PreviewStrip({ ids, recipe, max = 6 }: { ids: string[]; recipe: Recipe; max?: number }) {
  const sig = JSON.stringify([recipe.base, recipe.steps]), [seen, setSeen] = useState(false), [failed, setFailed] = useState(false)
  if (!ids.length) return null
  const skip = notShown(recipe, ids.length), words = { matchExposure: 'matched brightness', blemish: 'healed blemishes' } as Record<string, string>
  return <div className="strip"><div className="strip-in">{ids.slice(0, max).map((id) => <Shot key={id} id={id} sig={sig} make={() => previewEdit(recipe, id, ids)} label="with this recipe" onSeen={(v) => (v ? setSeen(true) : setFailed(true))} />)}</div>
    <p className="hint0">{seen ? 'Hover over a photo to see it before.' : failed ? 'Previews aren’t available right now. The recipe still works.' : 'Working out the preview.'}{skip.length ? ` Not shown here: ${skip.map((s) => words[s]).join(', ')}.` : ''}</p></div>
}
