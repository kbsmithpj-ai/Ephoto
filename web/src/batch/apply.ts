/** Who gives an edit and who gets it, for "Apply edit to others". No network, no stores. */
import type { Photo } from '../types/models'

/** a longer pause than this between two shots starts another scene */
const PAUSE = 10 * 60_000
/** The photos taken in one go with this one: same camera, and no long pause between one shot and the next. In the order given, without the photo itself. */
export function sameScene(id: string, ids: string[], photos: Map<string, Photo>): string[] {
  const me = photos.get(id), at = (p: Photo) => Date.parse(p.takenAt ?? '')
  if (!me || Number.isNaN(at(me))) return []
  const row = [...new Set([id, ...ids])].flatMap((x) => { const p = photos.get(x); return p && p.camera === me.camera && !Number.isNaN(at(p)) ? [p] : [] }).sort((a, b) => at(a) - at(b))
  let a = row.indexOf(me), b = a
  while (a > 0 && at(row[a]) - at(row[a - 1]) <= PAUSE) a--
  while (b < row.length - 1 && at(row[b + 1]) - at(row[b]) <= PAUSE) b++
  const scene = new Set(row.slice(a, b + 1).map((p) => p.id))
  return ids.filter((x) => x !== id && scene.has(x))
}

/** The photo whose edit is meant: the highlighted one, else the first edited one of the selection. When none is edited, the highlighted one, to be edited first. */
export function pickSource(ids: string[], active: string | null, edited: (id: string) => boolean): string {
  const first = active && (ids.includes(active) || !ids.length) ? active : ids[0]
  return edited(first) ? first : ids.find(edited) ?? first
}
