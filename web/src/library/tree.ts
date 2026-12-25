/** Folder tree built from the photos' folder paths. Pure. */
import { tally } from './format'

export interface FolderNode { path: string; name: string; /** photos in this folder and below */ count: number; children: FolderNode[] }

export function buildTree(folders: Iterable<string>): FolderNode[] {
  const own = tally(folders)
  const root: FolderNode = { path: '', name: '', count: 0, children: [] }
  for (const [path, n] of own) {
    const win = path.includes('\\'), sep = win ? '\\' : '/'
    const parts = path.split(sep).filter(Boolean)
    let at = root, acc = path.startsWith('\\\\') ? '\\\\' : win ? '' : '/'
    for (const part of parts) {
      acc = acc === '' || acc.endsWith(sep) ? acc + part : acc + sep + part
      let k = at.children.find((c) => c.name === part)
      if (!k) at.children.push((k = { path: acc, name: part, count: 0, children: [] }))
      k.count += n; at = k
    }
  }
  const sort = (n: FolderNode) => { n.children.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).forEach(sort); return n }
  /** holds nothing but one folder */
  const passing = (n: FolderNode) => n.children.length === 1 && !own.has(n.path)
  // skip the uninteresting shared prefix: start where the tree branches or first holds photos
  const lift = (n: FolderNode): FolderNode => (passing(n) ? lift(n.children[0]) : n)
  // such a folder shows as one line: 2025/Portraits
  const chain = (n: FolderNode): FolderNode => (passing(n) ? chain({ ...n.children[0], name: `${n.name}/${n.children[0].name}` }) : { ...n, children: n.children.map(chain) })
  return sort(root).children.map(lift).flatMap((n) => (own.has(n.path) || n.children.length < 2 ? [n] : n.children.map(chain)))
}
