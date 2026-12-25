/** Grid geometry. Pure, so 10k photos can be laid out in a few ms and hit-tested without the DOM. */
export interface Cell { id: string; index: number; x: number; w: number }
export interface Row { y: number; h: number; imgH: number; cells: Cell[] }
export interface GridLayout { rows: Row[]; height: number; rowOf: Map<string, number> }
export interface LayoutOptions { width: number; size: number; gap: number; footer: number }

const clampAspect = (a: number) => Math.min(3.4, Math.max(0.4, a > 0 && Number.isFinite(a) ? a : 1.5))

/** rows of equal height that fill the width, keeping every photo's shape */
export function justified(items: { id: string; aspect: number }[], o: LayoutOptions): GridLayout {
  const rows: Row[] = [], rowOf = new Map<string, number>()
  let y = 0, from = 0, sum = 0
  const close = (to: number, total: number, stretch: boolean) => {
    const n = to - from, free = o.width - o.gap * (n - 1)
    const imgH = Math.round(stretch ? free / total : Math.min(o.size, free / total))
    const cells: Cell[] = []
    let x = 0
    for (let i = from; i < to; i++) {
      const last = stretch && i === to - 1
      const w = last ? o.width - x : Math.round(imgH * clampAspect(items[i].aspect))
      cells.push({ id: items[i].id, index: i, x, w }); rowOf.set(items[i].id, rows.length); x += w + o.gap
    }
    rows.push({ y, h: imgH + o.footer, imgH, cells }); y += imgH + o.footer + o.gap; from = to
  }
  for (let i = 0; i < items.length; i++) {
    const a = clampAspect(items[i].aspect), n = i - from + 1
    const withH = (o.width - o.gap * (n - 1)) / (sum + a)
    if (withH <= o.size) {
      // close before or after this photo, whichever lands nearer the asked-for height
      const withoutH = n > 1 ? (o.width - o.gap * (n - 2)) / sum : Infinity
      if (withoutH - o.size < o.size - withH) { close(i, sum, true); sum = a; if (o.width / a <= o.size) { close(i + 1, a, true); sum = 0 } }
      else { close(i + 1, sum + a, true); sum = 0 }
    } else sum += a
  }
  if (from < items.length) close(items.length, sum, false)
  return { rows, height: Math.max(0, y - o.gap), rowOf }
}

/** equal cells */
export function uniform(items: { id: string }[], o: LayoutOptions): GridLayout {
  const cols = Math.max(1, Math.floor((o.width + o.gap) / (o.size * 1.2 + o.gap)))
  const w = (o.width - o.gap * (cols - 1)) / cols, imgH = Math.round(w * 0.78)
  const rows: Row[] = [], rowOf = new Map<string, number>(), h = imgH + o.footer
  for (let i = 0; i < items.length; i += cols) {
    const cells = items.slice(i, i + cols).map((p, k) => ({ id: p.id, index: i + k, x: Math.round(k * (w + o.gap)), w: Math.round(w) }))
    for (const c of cells) rowOf.set(c.id, rows.length)
    rows.push({ y: rows.length * (h + o.gap), h, imgH, cells })
  }
  return { rows, height: Math.max(0, rows.length * (h + o.gap) - o.gap), rowOf }
}

/** ids of cells touching the rectangle (content coordinates) */
export function hit(l: GridLayout, r: { x0: number; y0: number; x1: number; y1: number }): string[] {
  const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1), y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1), out: string[] = []
  for (const row of l.rows) {
    if (row.y > y1) break
    if (row.y + row.h < y0) continue
    for (const c of row.cells) if (c.x <= x1 && c.x + c.w >= x0) out.push(c.id)
  }
  return out
}

/** photo above / below, nearest by centre */
export function vertical(l: GridLayout, id: string, dir: 1 | -1): string | null {
  const r = l.rowOf.get(id); if (r === undefined) return null
  const me = l.rows[r].cells.find((c) => c.id === id)!, next = l.rows[r + dir]; if (!next) return null
  const mid = me.x + me.w / 2
  return next.cells.reduce((a, b) => (Math.abs(b.x + b.w / 2 - mid) < Math.abs(a.x + a.w / 2 - mid) ? b : a)).id
}

/** photos-per-screen packing for survey view: the column count that gives the largest images */
export function survey(aspects: number[], width: number, height: number, gap: number, footer: number): { cols: number; rows: number } {
  let best = { cols: 1, rows: aspects.length, area: 0 }
  for (let cols = 1; cols <= aspects.length; cols++) {
    const rows = Math.ceil(aspects.length / cols), w = (width - gap * (cols - 1)) / cols, h = (height - gap * (rows - 1)) / rows - footer
    if (h <= 0) continue
    const area = aspects.reduce((s, a) => { const iw = Math.min(w, h * a); return s + (iw * iw) / a }, 0)
    if (area > best.area) best = { cols, rows, area }
  }
  return best
}
