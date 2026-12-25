import { create } from 'zustand'
export interface Toast { id: number; kind: 'info' | 'error' | 'success'; title: string; detail?: string; action?: { label: string; run(): void } }
export const useToasts = create<{ items: Toast[] }>(() => ({ items: [] }))
let n = 0
/** detail: a sentence, or what was caught */
const add = (kind: Toast['kind'], ms: number) => (title: string, detail?: unknown, action?: Toast['action']) => {
  const id = ++n
  useToasts.setState((s) => ({ items: [...s.items.slice(-3), { id, kind, title, detail: typeof detail === 'object' ? (detail as Error)?.message : detail as string, action }] }))
  setTimeout(() => toast.dismiss(id), action ? 8000 : ms)
}
export const toast = {
  show: add('info', 2600),
  success: add('success', 3500),
  error: add('error', 8000),
  dismiss: (id: number) => useToasts.setState((s) => ({ items: s.items.filter((t) => t.id !== id) })),
}
