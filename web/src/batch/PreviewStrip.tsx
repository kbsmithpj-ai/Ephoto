import { useEffect, useRef, useState } from 'react'
import { renderPool } from '../services/renderPool'
import { useLibrary } from '../state/library'
import type { Recipe } from '../types/models'
import { Thumb } from '../library/Thumb'
import { stem } from '../library/format'
import { notShown, previewEdit } from './preview'

function Shot({ id, recipe, group, onSeen }: { id: string; recipe: Recipe; group: string[]; onSeen(v: boolean): void }) {
  const p = useLibrary((s) => s.photos.get(id)), canvas = useRef<HTMLCanvasElement>(null)
  const [state, setState] = useState<'busy' | 'ok' | 'none'>('busy'), [a, setA] = useState(p?.aspect || 1.5)
  const sig = JSON.stringify([recipe.base, recipe.steps])
  useEffect(() => {
    if (!p) return
    const ac = new AbortController()
    setState((s) => (s === 'ok' ? s : 'busy'))
    const t = setTimeout(async () => {
      try {
        const [bmp] = await renderPool.previews(id, [await previewEdit(recipe, id, group)], 420, ac.signal)
        if (ac.signal.aborted) return void bmp?.close()
        const c = canvas.current
        if (!bmp || !c) { onSeen(false); return setState('none') }
        c.width = bmp.width; c.height = bmp.height; setA(bmp.width / bmp.height)
        c.getContext('2d')!.drawImage(bmp, 0, 0); bmp.close(); setState('ok'); onSeen(true)
      } catch { if (!ac.signal.aborted) { setState('none'); onSeen(false) } }
    }, 140)
    return () => { ac.abort(); clearTimeout(t) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, sig, p?.thumbRev])
  if (!p) return null
  return <figure className={`shot ${state}`} tabIndex={0} aria-label={`${p.fileName}, with this recipe`}>
    <div style={{ aspectRatio: String(state === 'ok' ? a : p.aspect || 1.5) }}><Thumb photo={p} size={512} /><canvas ref={canvas} /><i>{state === 'ok' ? 'Before' : state === 'none' ? 'No preview' : ''}</i></div>
    <figcaption>{stem(p.fileName)}</figcaption></figure>
}

/** The recipe on the first few selected photos. Hover or focus one to see it before. */
export function PreviewStrip({ ids, recipe, max = 6 }: { ids: string[]; recipe: Recipe; max?: number }) {
  const [seen, setSeen] = useState(false), [failed, setFailed] = useState(false)
  if (!ids.length) return null
  const skip = notShown(recipe, ids.length), words = { matchExposure: 'matched brightness', blemish: 'healed blemishes' } as Record<string, string>
  return <div className="strip"><div className="strip-in">{ids.slice(0, max).map((id) => <Shot key={id} id={id} recipe={recipe} group={ids} onSeen={(v) => (v ? setSeen(true) : setFailed(true))} />)}</div>
    <p className="hint0">{seen ? 'Hover over a photo to see it before.' : failed ? 'Previews aren’t available right now. The recipe still works.' : 'Working out the preview.'}{skip.length ? ` Not shown here: ${skip.map((s) => words[s]).join(', ')}.` : ''}</p></div>
}
