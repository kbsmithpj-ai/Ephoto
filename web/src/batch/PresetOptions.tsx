import type { Preset } from '../types/models'

/** the presets by group, for the inside of a <select> */
export function PresetOptions({ presets, prefix = '', suffix = '' }: { presets: Preset[]; prefix?: string; suffix?: string }) {
  return [...new Set(presets.map((p) => p.group))].map((g) => <optgroup key={g} label={g + suffix}>{presets.filter((p) => p.group === g).map((p) => <option key={p.id} value={prefix + p.id}>{p.name}</option>)}</optgroup>)
}
