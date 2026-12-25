/** Folder tree built from the photos' folder paths. Pure. */
export interface FolderNode { path: string; name: string; /** photos in this folder and below */ count: number; children: FolderNode[] }

export function buildTree(folders: Iterable<string>): FolderNode[] {
  const own = new Map<string, number>()
  for (const f of folders) own.set(f, (own.get(f) ?? 0) + 1)
  interface N extends FolderNode { kids: Map<string, N> }
  const root: N = { path: '', name: '', count: 0, children: [], kids: new Map() }
  for (const [path, n] of own) {
    const win = path.includes('\\'), sep = win ? '\\' : '/'
    const parts = path.split(sep).filter(Boolean)
    let at = root, acc = path.startsWith('\\\\') ? '\\\\' : win ? '' : '/'
    for (const part of parts) {
      acc = acc === '' || acc.endsWith(sep) ? acc + part : acc + sep + part
      let k = at.kids.get(part)
      if (!k) at.kids.set(part, (k = { path: acc, name: part, count: 0, children: [], kids: new Map() }))
      k.count += n; at = k
    }
  }
  const finish = (n: N): FolderNode => ({ path: n.path, name: n.name, count: n.count, children: [...n.kids.values()].map(finish).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })) })
  // skip the uninteresting shared prefix: start where the tree branches or first holds photos
  const lift = (n: FolderNode): FolderNode => (n.children.length === 1 && !own.has(n.path) ? lift(n.children[0]) : n)
  // a folder holding nothing but one folder shows as one line: 2025/Portraits
  const chain = (n: FolderNode): FolderNode => (n.children.length === 1 && !own.has(n.path) ? chain({ ...n.children[0], name: `${n.name}/${n.children[0].name}` }) : { ...n, children: n.children.map(chain) })
  return finish(root).children.map(lift).flatMap((n) => (own.has(n.path) || n.children.length < 2 ? [n] : n.children.map(chain)))
}
