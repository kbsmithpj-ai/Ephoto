/** User presets (shared with the library and batch dialogs) and favorites (kept in the server's settings). */
import { api } from '../api/client'
import { loadStyles, useStyles } from '../batch/run'
import { saveSettings, useSession, type Settings } from '../shell/session'
import type { Preset } from '../types/models'
import { toast } from '../ui/toast'

const NONE: string[] = []
const favorites = (s: { settings: Settings }) => (s.settings as { favoritePresets?: string[] }).favoritePresets ?? NONE
export const useFavorites = () => useSession(favorites)
export function toggleFavorite(id: string) {
  const f = new Set(favorites(useSession.getState()))
  if (!f.delete(id)) f.add(id)
  void saveSettings({ favoritePresets: [...f] } as Partial<Settings>)
}
export async function savePreset(p: Omit<Preset, 'id'> & { id?: string }) { await api.savePreset(p); await loadStyles() }
export async function deletePreset(p: Preset) {
  try {
    await api.deletePreset(p.id)
    useStyles.setState((s) => ({ presets: s.presets.filter((x) => x.id !== p.id) }))
    toast.show(`Deleted “${p.name}”`, undefined, { label: 'Undo', run: () => void savePreset(p) })
  } catch (e) { toast.error('Preset not deleted', e) }
}
