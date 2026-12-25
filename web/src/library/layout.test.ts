import { describe, expect, it } from 'vitest'
import { hit, justified, survey, uniform, vertical } from './layout'

const items = Array.from({ length: 10_000 }, (_, i) => ({ id: 'p' + i, aspect: [1.5, 0.667, 1, 1.5, 2.7][i % 5] }))
const o = { width: 1200, size: 220, gap: 8, footer: 24 }

describe('justified', () => {
  const l = justified(items, o)
  it('keeps every photo, in order', () => expect(l.rows.flatMap((r) => r.cells.map((c) => c.index))).toEqual(items.map((_, i) => i)))
  it('fills the width on every row but the last', () => { for (const r of l.rows.slice(0, -1)) { const c = r.cells.at(-1)!; expect(c.x + c.w).toBe(1200) } })
  it('stays near the asked-for height', () => { for (const r of l.rows.slice(0, -1)) { expect(r.imgH).toBeGreaterThan(130); expect(r.imgH).toBeLessThan(360) } })
  it('is fast enough to run while dragging the size slider', () => { const t = performance.now(); justified(items, o); expect(performance.now() - t).toBeLessThan(60) })
  it('handles empty, one, and one very wide photo', () => {
    expect(justified([], o).rows).toEqual([])
    expect(justified([{ id: 'a', aspect: 1.5 }], o).rows[0].imgH).toBe(220)
    expect(justified([{ id: 'a', aspect: 9 }], { ...o, width: 300 }).rows[0].cells[0].w).toBeLessThanOrEqual(300)
  })
})
describe('navigation and selection', () => {
  const l = uniform(items.slice(0, 40), o)
  const cols = l.rows[0].cells.length
  it('moves straight down and up', () => { expect(vertical(l, 'p1', 1)).toBe('p' + (cols + 1)); expect(vertical(l, 'p' + (cols + 1), -1)).toBe('p1'); expect(vertical(l, 'p0', -1)).toBeNull() })
  it('rubber band picks the touched cells, dragged either way', () => {
    const c = l.rows[1].cells[1], y = l.rows[1].y
    expect(hit(l, { x0: c.x + 5, y0: y + 5, x1: 5, y1: 5 })).toEqual(['p0', 'p1', 'p' + cols, 'p' + (cols + 1)])
  })
})
it('survey fills a wide screen side by side', () => { expect(survey([1.5, 1.5], 1600, 700, 8, 30).cols).toBe(2); expect(survey([1.5, 1.5, 1.5, 1.5], 1600, 900, 8, 30).cols).toBe(2) })
