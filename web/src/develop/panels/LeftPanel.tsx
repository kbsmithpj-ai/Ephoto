import { useEffect } from 'react'
import { hoverPreview } from '../controls/hover'
import { cap } from '../params'
import { useUi, type LeftTab } from '../ui'
import { HistoryPanel, SnapshotsPanel } from './HistoryPanel'
import { LooksPanel } from './LooksPanel'
import { PresetsPanel } from './PresetsPanel'

const TABS = { presets: PresetsPanel, looks: LooksPanel, history: HistoryPanel, snapshots: SnapshotsPanel }
export function LeftPanel() {
  const tab = useUi((s) => s.leftTab), Panel = TABS[tab]
  useEffect(() => () => hoverPreview(null), []) // Tab hides the panel under the pointer: the previewed look must not stay on the photo
  return (
    <aside className="dv-left" aria-label="Presets and history">
      <div className="dv-tabs" role="tablist">{(Object.keys(TABS) as LeftTab[]).map((k) => <button type="button" role="tab" key={k} aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => useUi.setState({ leftTab: k, preview: null })}>{cap(k)}</button>)}</div>
      <Panel />
    </aside>
  )
}
