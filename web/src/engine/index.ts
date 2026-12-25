import type { Engine } from './types'
export * from './types'
/** STUB - implemented by the engine workstream. */
export function createEngine(_canvas: HTMLCanvasElement | OffscreenCanvas): Engine { throw new Error('not implemented') }
