import { lazy, Suspense, useEffect, useRef } from 'react'
import { BatchDialog } from './batch/BatchDialog'
import { SyncDialog } from './batch/SyncDialog'
import { loadStyles } from './batch/run'
import LibraryView from './library/LibraryView'
import { closeDialog, useDialogs } from './shell/dialogs'
import { DropToImport } from './shell/DropToImport'
import { ExportDialog } from './shell/ExportDialog'
import { ImportDialog } from './shell/ImportDialog'
import { RemoveDialog } from './shell/RemoveDialog'
import { LocateDialog } from './develop/LocateDialog'
import { Offline, ServerStopped } from './shell/Offline'
import { startSession, useSession } from './shell/session'
import { SettingsDialog } from './shell/SettingsDialog'
import { ShortcutsDialog } from './shell/ShortcutsDialog'
import { TopBar } from './shell/TopBar'
import { useShortcuts } from './shell/useShortcuts'
import { useLibrary } from './state/library'
import { Progress, Toasts } from './ui/kit'
import { useToasts } from './ui/toast'
import './shell/shell.css'

const loadDevelop = () => import('./develop/DevelopView')
const DevelopView = lazy(loadDevelop)

function Dialogs() {
  const d = useDialogs((s) => s.open)
  // showModal() lands on the close button; the main action (or the marked field) is what Enter should mean
  useEffect(() => {
    if (!d || d.kind === 'batch') return
    // some dialogs load before their main button is ready; stop trying once the person has moved focus themselves
    let raf = 0; const t0 = performance.now()
    const go = () => {
      const at = document.activeElement, box = document.querySelector('dialog[open]')
      if (at && at !== document.body && !(at.closest('dialog[open] header') || at === box)) return
      const b = box?.querySelector('footer .btn-primary:not(:disabled)') as HTMLElement | null
      if (b) b.focus(); else if (performance.now() - t0 < 1500) raf = requestAnimationFrame(go)
    }
    go(); return () => cancelAnimationFrame(raf)
  }, [d])
  switch (d?.kind) {
    case 'batch': return <BatchDialog ids={d.ids} start={d.edit} onClose={closeDialog} />
    case 'sync': return <SyncDialog ids={d.ids} mode={d.mode} onClose={closeDialog} />
    case 'export': return <ExportDialog ids={d.ids} onClose={closeDialog} />
    case 'import': return <ImportDialog onClose={closeDialog} />
    case 'remove': return <RemoveDialog ids={d.ids} onClose={closeDialog} />
    case 'locate': { const p = useLibrary.getState().photos.get(d.id); return p ? <LocateDialog photo={p} onClose={closeDialog} /> : null }
    case 'settings': return <SettingsDialog onClose={closeDialog} />
    case 'shortcuts': return <ShortcutsDialog onClose={closeDialog} />
    default: return null
  }
}

/** toasts live in the top layer, re-raised on each change, so an open dialog never hides them */
function ToastLayer() {
  const ref = useRef<HTMLDivElement>(null), items = useToasts((s) => s.items)
  useEffect(() => { const el = ref.current; if (!el?.showPopover) return; if (el.matches(':popover-open')) el.hidePopover(); if (items.length) el.showPopover() }, [items])
  return <div ref={ref} popover="manual" className="toast-layer"><Toasts /></div>
}

/** after a mouse click, give the keyboard back to the photo shortcuts (Space would otherwise press the button again) */
const releaseFocus = (e: React.MouseEvent) => {
  const b = (e.target as Element).closest?.('button')
  if (b && e.detail > 0 && b === document.activeElement && !b.closest('dialog, .menu')) b.blur()
}

export default function App() {
  const view = useLibrary((s) => s.view), ready = useLibrary((s) => s.ready), connection = useSession((s) => s.connection)
  useShortcuts()
  useEffect(() => { startSession(); const t = setTimeout(() => void loadDevelop().catch(() => {}), 1200); return () => clearTimeout(t) }, [])
  useEffect(() => { if (connection === 'online') void loadStyles() }, [connection])
  if (!ready) return connection === 'offline' ? <Offline /> : <div className="boot"><Progress value={null} label="Opening your library" /><p>Opening your library</p></div>
  return <div className="app" onClick={releaseFocus}>
    <TopBar />
    {connection === 'offline' && <ServerStopped />}
    <div className="view">{view === 'develop' ? <Suspense fallback={null}><DevelopView /></Suspense> : <LibraryView />}</div>
    <Dialogs /><DropToImport /><ToastLayer />
  </div>
}
