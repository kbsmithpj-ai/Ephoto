import { useEffect } from 'react'
import { hoverPreview } from '../controls/hover'
import { useUi, type LeftTab } from '../ui'
import { HistoryPanel, SnapshotsPanel } from './HistoryPanel'
import { LooksPanel } from './LooksPanel'
import { PresetsPanel } from './PresetsPanel'

const TABS = { presets: ['Presets', PresetsPanel], looks: ['Looks', LooksPanel], history: ['History', HistoryPanel], snapshots: ['Snapshots', SnapshotsPanel] } as const
export function LeftPanel() {
  const tab = useUi((s) => s.leftTab), Panel = TABS[tab][1]
  useEffect(() => () => hoverPreview(null), []) // Tab hides the panel under the pointer: the previewed look must not stay on the photo
  return (
    <aside className="dv-left" aria-label="Presets and history">
      <div className="dv-tabs" role="tablist">{(Object.keys(TABS) as LeftTab[]).map((k) => <button type="button" role="tab" key={k} aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => useUi.setState({ leftTab: k, preview: null })}>{TABS[k][0]}</button>)}</div>
      <Panel />
    </aside>
  )
}
