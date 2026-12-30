import { useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { Thumb } from '../library/Thumb'
import { useDevelop } from '../state/develop'
import { useLib, useLibrary } from '../state/library'
import { SECTIONS, type EditParams, type SectionKey } from '../types/edits'
import type { Recipe, SettingsFit } from '../types/models'
import { Button, Checkbox, cx, Dialog } from '../ui/kit'
import { store, stored } from '../ui/stored'
import { pickSource, sameScene } from './apply'
import { previewEdit } from './preview'
import { Shot } from './PreviewStrip'
import { changedSections } from './RecipeEditor'
import { currentEdit, nameOf, nPhotos, runRecipeJob, USUAL } from './run'
import { SectionPicker } from './SectionPicker'
import './batch.css'

const KEY = 'ephoto.apply', SHOWN = 60, SOURCES = 24
type Scope = 'selected' | 'scene' | 'view'
const SCOPES: Record<Scope, string> = { selected: 'Selected photos', scene: 'Taken around the same time', view: 'Everything in this view' }

/** Edit one photo, give its edit to many: from which photo on the left, to which photos and what they will look like on the right. */
export function ApplyDialog({ ids, from: given, onClose }: { ids: string[]; from?: string; onClose(): void }) {
  const { photos, visible } = useLib('photos', 'visible')
  const [from, setFrom] = useState(() => {
    const d = useDevelop.getState(), s = useLibrary.getState()
    return given ?? pickSource(ids, s.activeId, (id) => !!s.photos.get(id)?.edited || (d.photoId === id && !!d.info && changedSections(d.edit).length > 0))
  })
  const [edit, setEdit] = useState<EditParams | null>(null), [shot, setShot] = useState<Required<SettingsFit> | null>(null), [err, setErr] = useState<string | null>(null), [unread, setUnread] = useState(false)
  const [chosen, setScope] = useState<Scope | null>(null), [skip, setSkip] = useState<boolean | null>(null), [off, setOff] = useState<ReadonlySet<string>>(new Set())
  const [keys, setKeys] = useState<SectionKey[]>(USUAL), [fit, setFit] = useState<{ light: boolean; wb: boolean }>(() => ({ light: true, wb: true, ...stored(KEY, {}) }))
  const [choosing, setChoosing] = useState(false), [swapping, setSwapping] = useState(false)

  useEffect(() => {
    let live = true
    setEdit(null); setShot(null); setErr(null); setUnread(false)
    currentEdit(from).then((e) => live && setEdit(structuredClone(e)), (e) => live && setErr((e as Error).message))
    Promise.all([api.analyze(from), api.info(from)]).then(([a, i]) => live && setShot({ ev: a.medianEv, wb: i.asShot, film: i.filmSimulation }), () => live && setUnread(true))
    return () => { live = false }
  }, [from])

  // ---- who gets it
  const groups = useMemo<Record<Scope, string[]>>(() => ({ selected: ids.filter((id) => id !== from), scene: sameScene(from, visible, photos), view: visible.filter((id) => id !== from) }), [ids, from, visible, photos])
  const scope = chosen ?? (['selected', 'scene', 'view'] as const).find((s) => groups[s].length) ?? 'view', group = groups[scope]
  // photos picked by hand all get it; a wider net leaves finished ones alone
  const skipping = skip ?? scope !== 'selected', done = group.filter((id) => photos.get(id)?.edited)
  const gets = (id: string) => !off.has(id) && !(skipping && photos.get(id)?.edited), to = group.filter(gets)
  const sources = useMemo(() => [...new Set([...ids, ...visible])].filter((id) => photos.get(id)?.edited).slice(0, SOURCES), [ids, visible, photos])

  // ---- what they get
  const changed = edit ? changedSections(edit) : [], none = !!edit && !changed.length
  const canLight = keys.includes('basic') && !unread, canWb = keys.includes('wb') && !!edit && edit.wb.mode !== 'asShot' && !unread
  const p = photos.get(from), recipe = useMemo<Recipe | null>(() => edit && (shot || unread) ? {
    id: 'apply', name: `Edit from ${nameOf(from)}`, description: '', builtin: false, base: 'onTop',
    steps: [{ type: 'settings', edit, sections: keys, ...(p && { size: { width: p.width, height: p.height } }), ...(shot && { fit: { film: shot.film, ...(fit.light && { ev: shot.ev }), ...(fit.wb && { wb: shot.wb }) } }) }],
  } : null, [edit, shot, unread, keys, fit, from, p?.width, p?.height])
  const sig = useMemo(() => JSON.stringify(recipe?.steps), [recipe])
  const usual = keys.length === USUAL.length && USUAL.every((k) => keys.includes(k)), named = SECTIONS.filter((s) => keys.includes(s.key)).map((s) => s.label)

  const put = (f: Partial<typeof fit>) => { const n = { ...fit, ...f }; setFit(n); store(KEY, n) }
  const toggle = (id: string, on: boolean) => {
    // ticking a finished photo while those are skipped: from here on each photo speaks for itself
    if (on && skipping && photos.get(id)?.edited) { setSkip(false); setOff(new Set([...off, ...done].filter((x) => x !== id))) }
    else { const n = new Set(off); on ? n.delete(id) : n.add(id); setOff(n) }
  }
  const go = () => { if (!recipe || !to.length) return; onClose(); void runRecipeJob(recipe, to) }
  const develop = () => { onClose(); const s = useLibrary.getState(); useLibrary.setState({ activeId: from, ...(!s.selection.has(from) && { selection: new Set([from]) }) }); s.setView('develop') }

  return <Dialog title="Apply edit to others" onClose={onClose} width={1040} action={<Button variant="primary" disabled={!recipe || none || !to.length || !keys.length} onClick={go}>{`Apply to ${nPhotos(to.length)}`}</Button>}>
    <div className="batch apply">
      <div className="apply-l">
        <div className="sync-h">{p && <Thumb photo={p} long={120} />}<div><p>Use the edit from</p><b>{nameOf(from)}</b>{sources.some((id) => id !== from) && <Button size="sm" variant="ghost" aria-expanded={swapping} onClick={() => setSwapping(!swapping)}>{swapping ? 'Keep this one' : 'Use another photo'}</Button>}</div></div>
        {swapping && <div className="apply-src" role="group" aria-label="Edited photos">{sources.map((id) => <button type="button" key={id} className={cx(id === from && 'on')} title={nameOf(id)} aria-label={`Use the edit from ${nameOf(id)}`} onClick={() => { setFrom(id); setSwapping(false) }}><Thumb photo={photos.get(id)!} long={80} /></button>)}</div>}
        {err && <p className="hint0 bad" role="alert">{err}</p>}
        <h3 id="apply-to">Apply to</h3>
        <div role="radiogroup" aria-labelledby="apply-to">{(Object.keys(SCOPES) as Scope[]).map((s) => <label key={s} className={cx('scope', !groups[s].length && 'off')}><input type="radio" name="scope" checked={scope === s} disabled={!groups[s].length} onChange={() => { setScope(s); setSkip(null); setOff(new Set()) }} /><span>{SCOPES[s]}</span><em className="num">{groups[s].length.toLocaleString()}</em></label>)}</div>
        {done.length > 0 && <Checkbox label={`Skip ${done.length.toLocaleString()} already edited`} checked={skipping} onChange={setSkip} />}
        <h3>Fit to each photo</h3>
        <Checkbox label="Match brightness" checked={fit.light && canLight} disabled={!canLight} onChange={(light) => put({ light })} />
        <Checkbox label="Adjust white balance to its light" checked={fit.wb && canWb} disabled={!canWb} onChange={(wb) => put({ wb })} />
        <p className="hint0">{unread ? `${nameOf(from)} can’t be measured, so the numbers are copied as they are.` : edit?.wb.mode === 'asShot' && keys.includes('wb') ? 'White balance is as shot here, so every photo keeps its own.' : 'Darker shots are brightened to match, and warmth shifts by the same amount from each photo’s own.'}</p>
        <h3>What to copy</h3>
        <p className="hint0">{usual ? 'The whole look. Crop, healing and masks stay with each photo.' : named.length ? named.join(', ') : 'Nothing yet'} <button type="button" className="link" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>{choosing ? 'Done' : 'Choose'}</button></p>
        {choosing && <SectionPicker value={keys} changed={changed} onChange={setKeys} />}
      </div>
      <div className="batch-r">{none
        ? <div className="empty small"><p>{`${nameOf(from)} has no edits yet. Edit it first: the other photos stay selected, and “Apply to others” at the top brings you back here.`}</p><Button variant="primary" onClick={develop}>Edit this photo</Button></div>
        : <><p className="hint0">{group.length ? 'This is how they will look. Hover to see one before, click to leave it out.' : 'No other photos here. Select some in the library or the filmstrip first.'}</p>
          <div className="apply-in">{group.slice(0, SHOWN).map((id) => <Shot key={id} id={id} sig={recipe ? sig : ''} make={recipe && keys.length ? () => previewEdit(recipe, id, []) : null} label="with this edit" className={gets(id) ? undefined : 'out'}>
            <label className="shot-pick"><input type="checkbox" aria-label={`Apply to ${nameOf(id)}`} checked={gets(id)} onChange={(e) => toggle(id, e.target.checked)} /></label></Shot>)}</div>
          {group.length > SHOWN && <p className="hint0">{`And ${nPhotos(group.length - SHOWN)} more, not shown here.`}</p>}</>}</div>
    </div>
  </Dialog>
}
