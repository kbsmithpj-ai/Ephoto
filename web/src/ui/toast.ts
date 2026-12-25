import { create } from 'zustand'
export interface Toast { id: number; kind: 'info' | 'error' | 'success'; title: string; detail?: string; action?: { label: string; run(): void } }
export const useToasts = create<{ items: Toast[] }>(() => ({ items: [] }))
let n = 0
const add = (t: Omit<Toast, 'id'>, ms: number) => {
  const id = ++n
  useToasts.setState((s) => ({ items: [...s.items.slice(-3), { ...t, id }] }))
  setTimeout(() => toast.dismiss(id), ms)
  return id
}
export const toast = {
  show: (title: string, detail?: string, action?: Toast['action']) => add({ kind: 'info', title, detail, action }, action ? 8000 : 2600),
  success: (title: string, detail?: string, action?: Toast['action']) => add({ kind: 'success', title, detail, action }, action ? 8000 : 3500),
  error: (title: string, detail?: string) => add({ kind: 'error', title, detail }, 8000),
  dismiss: (id: number) => useToasts.setState((s) => ({ items: s.items.filter((t) => t.id !== id) })),
}
