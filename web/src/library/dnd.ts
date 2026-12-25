/** Dragging photos inside the app (the ids travel in memory; dataTransfer only marks the drag as ours). */
export const PHOTO_MIME = 'application/x-ephoto'
export let dragging: string[] | null = null
export function startDrag(e: React.DragEvent, ids: string[]) {
  dragging = ids
  e.dataTransfer.setData(PHOTO_MIME, String(ids.length)); e.dataTransfer.effectAllowed = 'copy'
  const b = document.createElement('div'); b.className = 'drag-badge'; b.textContent = ids.length === 1 ? '1 photo' : `${ids.length} photos`
  document.body.append(b); e.dataTransfer.setDragImage(b, -12, -12); setTimeout(() => b.remove())
}
export const endDrag = () => { dragging = null }
export const isPhotoDrag = (e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes(PHOTO_MIME)
export const isFileDrag = (e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes('Files') && !isPhotoDrag(e)
