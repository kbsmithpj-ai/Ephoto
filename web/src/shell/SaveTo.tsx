import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { api } from '../api/client'
import type { DriveAccount } from '../types/models'
import { Button, Field, FolderRow, Segmented, Select } from '../ui/kit'

const useDrive = create<{ accounts: DriveAccount[] }>(() => ({ accounts: [] }))
const findDrive = async () => { const accounts = await api.drive(); useDrive.setState({ accounts }); return accounts }
export const within = (dest: string, a: DriveAccount[]) => a.find((x) => dest === x.path || (dest.startsWith(x.path) && (/[\\/]$/.test(x.path) || /[\\/]/.test(dest[x.path.length]))))
/** whether exports to this folder end up in Google Drive, as far as this window has looked */
export const goesToDrive = (dest: string) => !!within(dest, useDrive.getState().accounts)

/** Where an export goes. `onBrowse` opens the folder browser; `browsing` says that it is open. */
export function SaveTo({ dest, beside, browsing, onDest, onBrowse, children }: { dest: string; beside: string; browsing?: boolean; onDest(dest: string): void; onBrowse(): void; children?: React.ReactNode }) {
  const accounts = useDrive((s) => s.accounts), [missing, setMissing] = useState(false), [err, setErr] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => { findDrive().catch(() => {}) }, [])
  const here = within(dest, accounts)
  const toDrive = async (path?: string) => {
    setErr(''); setMissing(false); setBusy(true)
    try {
      const to = path ?? (await findDrive())[0]?.path
      if (to) onDest((await api.openDrive(to)).path); else setMissing(true)
    } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  const pick = (v: 'beside' | 'folder' | 'drive') => { if (v === 'drive') { if (!here || browsing) void toDrive(); return } setErr(''); setMissing(false); if (v === 'beside') onDest(''); else onBrowse() }
  return <Field label="Save to" grow>
    <Segmented label="Save to" value={browsing ? 'folder' : here ? 'drive' : dest ? 'folder' : 'beside'} onChange={pick} options={{ beside, folder: 'One folder', drive: 'Google Drive' }} />
    {busy && <p className="fine">Opening Google Drive. If your computer asks, let Ephoto use its files.</p>}
    {missing && <div className="drive-help" role="status"><p className="fine">Ephoto saves to Google Drive through Google’s own app, and it isn’t set up on this computer. <a href="https://www.google.com/drive/download/" target="_blank" rel="noreferrer">Get Google Drive for desktop</a>, sign in, then check again.</p><Button size="sm" disabled={busy} onClick={() => void toDrive()}>Check again</Button></div>}
    {err && <p className="fb-err" role="alert">{err}</p>}
    {here && !browsing && accounts.length > 1 && <Select label="Google account" value={here.path} onChange={(p) => void toDrive(p)} options={accounts.map((a) => ({ value: a.path, label: a.account }))} />}
    {dest && !browsing && <FolderRow path={dest} onChange={onBrowse}>{here ? dest.slice(here.path.length).split(/[\\/]/).filter(Boolean).join(' › ') || dest : dest}</FolderRow>}
    {children}
  </Field>
}
