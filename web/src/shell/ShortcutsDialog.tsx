import { Dialog, MAC } from '../ui/kit'

const M = MAC ? '⌘' : 'Ctrl', S = 'Shift'
const GROUPS: Record<string, string[][]> = {
  'Move around': [['Grid', 'G'], ['Loupe', 'E'], ['Compare selected photos', 'C'], ['Develop', 'D'], ['Next / previous photo', '←', '→'], ['Zoom in the loupe', 'Space'], ['Search', '/'], ['Hide side panels', 'Tab'], ['Full screen', 'F'], ['Filter bar', '\\'], ['Thumbnail size', '−', '+'], ['Bigger text and tools', M, '+'], ['Smaller text and tools', M, '−'], ['Normal size', M, '0']],
  'Sort and flag': [['Pick', 'P'], ['Reject', 'X'], ['Remove flag', 'U'], ['Rate, or clear with 0', '0–5'], ['Red, yellow, green, blue label', '6–9'], ['Select all', M, 'A'], ['Select none', M, 'D'], ['Extend selection', S, '←', '→'], ['Remove photo', 'Delete'], ['Undo', M, 'Z']],
  'Batch edit': [['Apply recipe to selection', S, 'R'], ['Remove blemishes from selection', 'Q'], ['Copy settings', M, 'C'], ['Choose which settings to copy', M, S, 'C'], ['Paste settings to selection', M, 'V'], ['Apply edit to others', M, S, 'S'], ['Make a virtual copy', M, '’'], ['Import', M, S, 'I'], ['Export', M, S, 'E']],
  Develop: [['Crop and straighten', 'R'], ['Heal and remove blemishes', 'Q'], ['Show spots, while healing', 'A'], ['Brush mask', 'K'], ['Linear gradient', 'M'], ['Radial gradient', S, 'M'], ['Brush size', '[', ']'], ['White balance picker', 'W'], ['Before / after', '\\'], ['Side by side', 'Y'], ['Clipping warnings', 'J'], ['Black & white', 'V'], ['Photo fills the window', 'Double-click'], ['Fit / 100%', 'Z'], ['Zoom the photo', '−', '+'], ['Undo', M, 'Z'], ['Redo', M, S, 'Z'], ['Reset all edits', M, S, 'R']],
}
export function ShortcutsDialog({ onClose }: { onClose(): void }) {
  return <Dialog title="Keyboard shortcuts" onClose={onClose} width={820}>
    <div className="keys">{Object.entries(GROUPS).map(([title, rows]) => <section key={title}><h3>{title}</h3><dl>{rows.map(([name, ...ks]) => <div key={name}><dt>{name}</dt><dd>{ks.map((k, i) => <kbd key={i} className="kbd">{k}</kbd>)}</dd></div>)}</dl></section>)}</div>
  </Dialog>
}
