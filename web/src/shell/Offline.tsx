import { useState } from 'react'
import { PlugZap } from 'lucide-react'
import { Button } from '../ui/kit'
import { tryConnect, useSession } from './session'

const again = 'Start Ephoto again the way you usually do. This window reconnects by itself.'
function Retry() {
  const [busy, setBusy] = useState(false)
  return <Button disabled={busy} onClick={async () => { setBusy(true); await tryConnect(); setBusy(false) }}>{busy ? 'Trying' : 'Try again'}</Button>
}
/** the window was opened but there is nothing to show yet */
export function Offline() {
  const err = useSession((s) => s.loadError)
  return <div className="boot"><PlugZap size={30} strokeWidth={1.4} /><h1>Ephoto isn’t running</h1><p>{again}</p>{err && !err.startsWith('Can’t reach') && <p className="fine">The server said: {err}</p>}<Retry /></div>
}
/** it stopped while working: keep the library on screen */
export function ServerStopped() {
  return <div className="stopped" role="alert"><PlugZap size={16} /><p><b>Ephoto has stopped.</b> Everything saved so far is safe, but changes made now won’t be kept. {again}</p><Retry /></div>
}
