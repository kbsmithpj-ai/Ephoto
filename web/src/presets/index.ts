import type { EditParams } from '../types/edits'
import type { Preset } from '../types/models'
/** STUB - implemented by the looks workstream; keep these exports. */
export const BUILTIN_PRESETS: Preset[] = []
/** groups in display order */
export const PRESET_GROUPS: string[] = []
/** amount 0..200: scales numeric deviations from default; look.amount scales too. Pure. */
export function applyPreset(edit: EditParams, _p: Preset, _amount = 100): EditParams { return edit }
