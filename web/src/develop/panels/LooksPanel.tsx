import { memo, useEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { api } from '../../api/client'
import { getLookLut, LOOK_GROUPS, LOOKS, LOOKS_NOTE, registerCube, unregisterCube, type LookMeta } from '../../looks'
import { useDevelop } from '../../state/develop'
import type { EditParams } from '../../types/edits'
import { uid } from '../../types/edits'
import { Button, IconButton } from '../../ui/kit'
import { toast } from '../../ui/toast'
import { dev } from '../actions'
import { hoverPreview } from '../controls/hover'
import { EditThumb } from '../controls/Thumbs'
import { Param } from '../params'

const ORDER = ['Fujifilm' as const, ...LOOK_GROUPS.filter((g) => g !== 'Fujifilm')]

export function LooksPanel() {
  const cur = useDevelop((s) => s.edit.look.id), film = useDevelop((s) => s.info?.filmSimulation)
  const [, bump] = useState(0), file = useRef<HTMLInputElement>(null)
  const redraw = () => bump((n) => n + 1)
  useEffect(() => { void loadLuts().then(redraw) }, [])
  const add = async (f: File) => {
    try {
      const text = await f.text(), name = f.name.replace(/\.cube$/i, ''), probe = 'check-' + uid()
      // read it once under a throwaway id so a broken file never reaches the catalog
      try { registerCube(probe, name, text) } finally { unregisterCube(probe) }
      const s = await api.addLut(name, text), l = registerCube(s.id, name, text)
      redraw(); toast.success(`Added “${l.name}”`)
    } catch (e) { toast.error('Couldn’t add that LUT', (e as Error).message) }
  }
  const remove = async (l: LookMeta) => {
    try {
      await api.deleteLut(l.id.replace(/^lut:/, ''))
      if (dev().edit.look.id === l.id) dev().update({ look: { id: 'auto', amount: 100 } }, 'Look: as shot')
      unregisterCube(l.id); redraw()
    } catch (e) { toast.error('LUT not removed', (e as Error).message) }
  }
  const auto: LookMeta = { id: 'auto', name: 'As shot', group: 'Fujifilm', mono: false, description: `The film simulation set in the camera: ${LOOKS.find((l) => l.id === film)?.name ?? 'Standard'}` }
  return <>
    {cur !== 'standard' && <div className="dv-applied"><Param p="look.amount" label="Look strength" min={0} max={200} def={100} format={(v) => `${v}%`} /></div>}
    <div className="dv-scroll" onPointerLeave={() => hoverPreview(null)}>
      {ORDER.map((g) => {
        const list = [...(g === 'Fujifilm' ? [auto] : []), ...LOOKS.filter((l) => l.group === g)]
        if (!list.length && g !== 'My LUTs') return null
        return <section key={g} className="dv-group"><h3 className="dv-gt">{g === 'Fujifilm' ? 'Fujifilm simulations' : g}</h3>
          <div className="dv-grid">{list.map((l) => <LookCard key={l.id} l={l} on={cur === l.id} onDelete={g === 'My LUTs' ? () => void remove(l) : undefined} />)}</div>
          {g === 'Fujifilm' && <p className="dv-hint dv-note">{LOOKS_NOTE}</p>}
          {g === 'My LUTs' && <div className="dv-pad"><p className="dv-hint">Use any .cube file as a look.</p><Button size="sm" onClick={() => file.current!.click()}>Add .cube file</Button></div>}
        </section>
      })}
      <input ref={file} type="file" accept=".cube" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void add(f); e.target.value = '' }} />
    </div>
  </>
}
async function loadLuts() {
  try { for (const l of await api.luts()) if (!getLookLut('lut:' + l.id.replace(/^lut:/, ''))) registerCube(l.id, l.name, await api.lut(l.id)) } catch { /* offline: built-in looks still work */ }
}
const LookCard = memo(function LookCard({ l, on, onDelete }: { l: LookMeta; on: boolean; onDelete?(): void }) {
  const make = (e: EditParams): EditParams => ({ ...e, look: { id: l.id, amount: 100 } })
  return (
    <div className={on ? 'dv-card on' : 'dv-card'} title={l.description} onPointerEnter={() => hoverPreview(make)}>
      <button type="button" className="dv-cardb" aria-pressed={on} onClick={() => { hoverPreview(null); dev().update({ look: { id: l.id, amount: 100 } }, `Look: ${l.name}`) }}><EditThumb id={`l:${l.id}`} make={make} /><span>{l.name}</span></button>
      {onDelete && <IconButton className="dv-star" label={`Remove ${l.name}`} onClick={onDelete}><Trash2 size={13} /></IconButton>}
    </div>
  )
})
