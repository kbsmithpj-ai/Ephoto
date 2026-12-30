import { useSyncExternalStore } from 'react'

declare global { interface Window { ephotoPixels?: number } }
/**
 * Screen pixels per CSS pixel, at the size the window is shown. Use this, never devicePixelRatio: Chrome, Edge and Firefox
 * count their own zoom in that, WebKit doesn't, so the Mac app says what it is (mac/Ephoto.swift). A resize event follows each change.
 */
export const pixelRatio = () => window.ephotoPixels || devicePixelRatio || 1

export const onResize = (changed: () => void) => { window.addEventListener('resize', changed); return () => window.removeEventListener('resize', changed) }
export const usePixelRatio = () => useSyncExternalStore(onResize, pixelRatio)
