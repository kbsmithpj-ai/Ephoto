import { useUi, type LeftTab } from '../ui'
import { HistoryPanel, SnapshotsPanel } from './HistoryPanel'
import { LooksPanel } from './LooksPanel'
import { PresetsPanel } from './PresetsPanel'

const TABS: [LeftTab, string][] = [['presets', 'Presets'], ['looks', 'Looks'], ['history', 'History'], ['snapshots', 'Snapshots']]
export function LeftPanel() {
  const tab = useUi((s) => s.leftTab)
  return (
    <aside className="dv-left" aria-label="Presets and history">
      <div className="dv-tabs" role="tablist">{TABS.map(([k, l]) => <button type="button" role="tab" key={k} aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => useUi.setState({ leftTab: k, preview: null })}>{l}</button>)}</div>
      {tab === 'presets' && <PresetsPanel />}
      {tab === 'looks' && <LooksPanel />}
      {tab === 'history' && <HistoryPanel />}
      {tab === 'snapshots' && <SnapshotsPanel />}
    </aside>
  )
}
