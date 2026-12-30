import { SECTIONS, type SectionKey } from '../types/edits'
import { Button, Checkbox } from '../ui/kit'

const ALL = SECTIONS.map((s) => s.key)
/** Tick the groups of settings to copy. `changed` = those that differ from an unedited photo */
export function SectionPicker({ value, changed, onChange }: { value: SectionKey[]; changed: SectionKey[]; onChange(v: SectionKey[]): void }) {
  return <div>
    <div className="sync-q"><Button size="sm" variant="ghost" onClick={() => onChange(ALL)}>All</Button><Button size="sm" variant="ghost" onClick={() => onChange([])}>None</Button><Button size="sm" variant="ghost" disabled={!changed.length} onClick={() => onChange(changed)}>Only what I changed</Button></div>
    <div className="cols">{SECTIONS.map((s) => <Checkbox key={s.key} checked={value.includes(s.key)} label={<>{s.label}{changed.includes(s.key) && <em className="chg">edited</em>}</>} onChange={(v) => onChange(ALL.filter((k) => (k === s.key ? v : value.includes(k))))} />)}</div>
  </div>
}
