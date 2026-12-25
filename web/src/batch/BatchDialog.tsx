import { useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { api } from '../api/client'
import { useLibrary } from '../state/library'
import type { Recipe } from '../types/models'
import { Button, cx, Dialog } from '../ui/kit'
import { toast } from '../ui/toast'
import { PreviewStrip } from './PreviewStrip'
import { RecipeEditor, stepsFromPhoto } from './RecipeEditor'
import { currentEdit, stepText, loadStyles, nameOf, nPhotos, runRecipeJob, useStyles } from './run'
import './batch.css'

export type Draft = Omit<Recipe, 'id'> & { id?: string }
const LAST = 'ephoto.lastRecipe'
const blank = (): Draft => ({ name: '', description: '', builtin: false, base: 'onTop', steps: [] })

/**
 * Apply a recipe to a group of photos: pick one on the left, see it on your own photos on the right, apply.
 * The last recipe used is preselected, so Shift+R, Enter repeats it.
 */
export function BatchDialog({ ids, start, onClose }: { ids: string[]; start?: 'new' | 'fromPhoto'; onClose(): void }) {
  const { recipes, loaded } = useStyles()
  const [sel, setSel] = useState<string | null>(() => localStorage.getItem(LAST)), [draft, setDraft] = useState<Draft | null>(start === 'new' ? blank() : null)
  const [confirming, setConfirming] = useState(false), [saving, setSaving] = useState(false)
  const activeId = useLibrary((s) => s.activeId), source = activeId && (ids.includes(activeId) || !ids.length) ? activeId : ids[0]
  const recipe = recipes.find((r) => r.id === sel) ?? recipes[0]
  const list = useRef<HTMLDivElement>(null), chosen = () => list.current?.querySelector<HTMLElement>('[aria-checked=true]')
  const mine = recipes.filter((r) => !r.builtin), stock = recipes.filter((r) => r.builtin)
  const duplicate = (r: Recipe) => setDraft({ ...structuredClone(r), id: undefined, builtin: false, name: `${r.name} copy` })

  const fromPhoto = async (id: string) => { try { const steps = stepsFromPhoto(await currentEdit(id), id); setDraft({ ...blank(), steps }) } catch (e) { toast.error('Couldn’t read that photo’s edit', e) } }
  useEffect(() => { void loadStyles(); if (start === 'fromPhoto' && ids[0]) void fromPhoto(ids[0]) }, [])
  useEffect(() => { setConfirming(false); chosen()?.scrollIntoView({ block: 'nearest' }) }, [recipe?.id])
  useEffect(() => { if (!draft) chosen()?.focus() }, [draft, loaded])

  const run = (r: Recipe) => { localStorage.setItem(LAST, r.id); onClose(); void runRecipeJob(r, ids) }
  const apply = () => { if (recipe && ids.length) run(recipe) }
  const save = async (): Promise<Recipe | null> => {
    if (!draft) return null
    setSaving(true)
    try {
      const r = await api.saveRecipe({ ...draft, name: draft.name.trim() || 'Untitled recipe', builtin: false })
      useStyles.setState((s) => ({ recipes: s.recipes.some((x) => x.id === r.id) ? s.recipes.map((x) => (x.id === r.id ? r : x)) : [r, ...s.recipes] }))
      setSel(r.id); setDraft(null); return r
    } catch (e) { toast.error('The recipe wasn’t saved', e); return null } finally { setSaving(false) }
  }
  const remove = async () => {
    if (!recipe) return
    try { await api.deleteRecipe(recipe.id); useStyles.setState((s) => ({ recipes: s.recipes.filter((x) => x.id !== recipe.id) })); setSel(null) } catch (e) { toast.error('The recipe wasn’t deleted', e) }
  }
  const move = (e: React.KeyboardEvent) => {
    const all = [...mine, ...stock], d = { Enter: 0, ArrowDown: 1, ArrowUp: -1 }[e.key]
    if (d === undefined) return
    e.preventDefault(); if (!d) return apply()
    const n = all[Math.max(0, Math.min(all.length - 1, all.findIndex((r) => r.id === recipe?.id) + d))]
    if (n) { setSel(n.id); requestAnimationFrame(() => chosen()?.focus()) }
  }

  if (draft) return <Dialog title={draft.id ? 'Edit recipe' : 'New recipe'} onClose={() => setDraft(null)} width={1040} footer={<>
    <Button variant="ghost" onClick={() => setDraft(null)}>Back to recipes</Button><Button variant={ids.length ? 'default' : 'primary'} disabled={!draft.steps.length || saving} onClick={() => void save()}>Save recipe</Button>
    {ids.length > 0 && <Button variant="primary" disabled={!draft.steps.length || saving} onClick={async () => { const r = await save(); if (r) run(r) }}>{`Save and apply to ${nPhotos(ids.length)}`}</Button>}</>}>
    <RecipeEditor draft={draft} set={(p) => setDraft((d) => d && { ...d, ...p })} source={source} ids={ids} />
  </Dialog>

  const card = (r: Recipe) => { const on = r.id === recipe?.id; return <button type="button" key={r.id} role="radio" aria-checked={on} tabIndex={on ? 0 : -1} className={cx('rcard', on && 'on')} onClick={() => setSel(r.id)} onDoubleClick={apply}>
    <b>{r.name}</b><span>{r.description || r.steps.map((s) => stepText(s)).join(', ')}</span></button> }
  return <Dialog title={ids.length ? `Apply a recipe to ${ids.length === 1 ? nameOf(ids[0]) : nPhotos(ids.length)}` : 'Recipes'} onClose={onClose} width={1040} footer={<>
    <Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!recipe || !ids.length} title={ids.length ? undefined : 'Select photos in the library first'} onClick={apply}>{ids.length ? `Apply to ${nPhotos(ids.length)}` : 'No photos selected'}</Button></>}>
    <div className="batch">
      <div className="batch-l">
        <div className="batch-list" role="radiogroup" aria-label="Recipes" ref={list} onKeyDown={move}>
          {mine.length > 0 && <h3>Yours</h3>}{mine.map(card)}{mine.length > 0 && stock.length > 0 && <h3>Built in</h3>}{stock.map(card)}
          {!recipes.length && <p className="hint">{loaded ? 'No recipes yet. Make one from steps, or from a photo you have already edited.' : 'Loading recipes'}</p>}
        </div>
        <div className="batch-new"><Button size="sm" icon={<Plus size={14} />} onClick={() => setDraft(blank())}>New recipe</Button>{source && <Button size="sm" variant="ghost" title={`Uses the edit on ${nameOf(source)}`} onClick={() => void fromPhoto(source)}>From this photo’s edit</Button>}</div>
      </div>
      {recipe && <div className="batch-r">
        <div className="batch-h"><div><h3>{recipe.name}</h3>{recipe.description && <p>{recipe.description}</p>}</div>
          <div className="batch-a">{recipe.builtin ? <Button size="sm" onClick={() => duplicate(recipe)}>Duplicate and edit</Button>
            : confirming ? <><Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Keep</Button><Button size="sm" variant="danger" onClick={() => void remove()}>Delete recipe</Button></>
            : <><Button size="sm" onClick={() => setDraft(structuredClone(recipe))}>Edit</Button><Button size="sm" variant="ghost" onClick={() => duplicate(recipe)}>Duplicate</Button><Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>Delete</Button></>}</div></div>
        <PreviewStrip ids={ids} recipe={recipe} />
        <ol className="steps-sum">{recipe.steps.map((s, i) => <li key={i}>{stepText(s)}</li>)}</ol>
        <p className="hint0">{recipe.base === 'fresh' ? 'Starts from an unedited photo. Crop, rotation, perspective, healing and masks are kept.' : 'Goes on top of the edits each photo already has.'} You can undo it afterwards.</p>
      </div>}
    </div>
  </Dialog>
}
