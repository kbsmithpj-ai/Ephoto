import { Dialog, Kbd } from '../ui/kit'

const M = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl', S = 'Shift'
type R = [string, ...string[]]
const GROUPS: { title: string; rows: R[] }[] = [
  { title: 'Move around', rows: [['Grid', 'G'], ['Loupe', 'E'], ['Compare selected photos', 'C'], ['Develop', 'D'], ['Next / previous photo', '←', '→'], ['Zoom in the loupe', 'Space'], ['Search', '/'], ['Hide side panels', 'Tab'], ['Full screen', 'F'], ['Filter bar', '\\'], ['Thumbnail size', '−', '+']] },
  { title: 'Sort and flag', rows: [['Pick', 'P'], ['Reject', 'X'], ['Remove flag', 'U'], ['Rate, or clear with 0', '0–5'], ['Red, yellow, green, blue label', '6–9'], ['Select all', M, 'A'], ['Select none', M, 'D'], ['Extend selection', S, '←', '→'], ['Remove photo', 'Delete'], ['Undo', M, 'Z']] },
  { title: 'Batch edit', rows: [['Apply recipe to selection', S, 'R'], ['Copy settings', M, 'C'], ['Choose which settings to copy', M, S, 'C'], ['Paste settings to selection', M, 'V'], ['Sync settings', M, S, 'S'], ['Make a virtual copy', M, '’'], ['Import', M, S, 'I'], ['Export', M, S, 'E']] },
  { title: 'Develop', rows: [['Crop and straighten', 'R'], ['Heal and remove blemishes', 'Q'], ['Show spots, while healing', 'A'], ['Brush mask', 'K'], ['Linear gradient', 'M'], ['Radial gradient', S, 'M'], ['Brush size', '[', ']'], ['White balance picker', 'W'], ['Before / after', '\\'], ['Side by side', 'Y'], ['Clipping warnings', 'J'], ['Black & white', 'V'], ['Fit / 100%', 'Z'], ['Undo', M, 'Z'], ['Redo', M, S, 'Z'], ['Reset all edits', M, S, 'R']] },
]
export function ShortcutsDialog({ onClose }: { onClose(): void }) {
  return <Dialog title="Keyboard shortcuts" onClose={onClose} width={820}>
    <div className="keys">{GROUPS.map((g) => <section key={g.title}><h3>{g.title}</h3><dl>{g.rows.map(([name, ...ks]) => <div key={name}><dt>{name}</dt><dd>{ks.map((k, i) => <Kbd key={i}>{k}</Kbd>)}</dd></div>)}</dl></section>)}</div>
  </Dialog>
}
