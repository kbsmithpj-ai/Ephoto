import { expect, it } from 'vitest'
import { buildTree } from './tree'
it('drops the shared prefix and adds counts up', () => {
  const t = buildTree(['/Users/k/Pictures/2024/06', '/Users/k/Pictures/2024/06', '/Users/k/Pictures/2024/07', '/Users/k/Pictures/2023'])
  expect(t.map((n) => [n.name, n.count])).toEqual([['2023', 1], ['2024', 3]])
  expect(t[1].children.map((n) => [n.path, n.count])).toEqual([['/Users/k/Pictures/2024/06', 2], ['/Users/k/Pictures/2024/07', 1]])
})
it('keeps a parent that has its own photos', () => { const t = buildTree(['/a/b', '/a/b/c']); expect(t).toHaveLength(1); expect([t[0].path, t[0].count, t[0].children[0].path]).toEqual(['/a/b', 2, '/a/b/c']) })
it('handles Windows paths and none at all', () => { expect(buildTree([])).toEqual([]); const t = buildTree(['C:\\Photos\\x', 'C:\\Photos\\y']); expect(t.map((n) => n.path)).toEqual(['C:\\Photos\\x', 'C:\\Photos\\y']) })
