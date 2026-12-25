import { describe, expect, it } from 'vitest'
import { defaultEdit, normalizeEdit } from '../types/edits'
import type { EditParams } from '../types/edits'
import type { ExportSettings, PhotoInfo, PixelLevel, PixelSource } from '../types/models'
import { Engine } from './engine'

/** a WebGL2 context that draws nothing but counts textures and draws, and can be lost */
function fakeCanvas() {
  const live = new Set<object>(), listeners: Record<string, (e: Event) => void> = {}, state = { live, draws: 0, lost: false, lose: () => { state.lost = true; listeners.webglcontextlost(new Event('webglcontextlost', { cancelable: true })) } }
  const calls: Record<string, (...a: never[]) => unknown> = {
    isContextLost: () => state.lost, getParameter: () => 16384, getExtension: () => ({}),
    getProgramParameter: (_: object, what: string) => (what === 'LINK_STATUS' ? true : 0),
    createTexture: () => { const t = {}; live.add(t); return t }, deleteTexture: (t: object) => live.delete(t),
    drawArrays: () => { state.draws++ }, drawArraysInstanced: () => { state.draws++ },
  }
  const gl = new Proxy({}, { get: (_, k: string) => calls[k] ?? (/^[A-Z0-9_]+$/.test(k) ? (/^(TEXTURE|COLOR_ATTACHMENT)0$/.test(k) ? 0 : k) : () => ({})) })
  const canvas = { width: 1, height: 1, getContext: () => gl, addEventListener: (k: string, f: (e: Event) => void) => { listeners[k] = f }, removeEventListener: () => {} }
  return { state, canvas: canvas as unknown as HTMLCanvasElement }
}
const info = (id: string): PhotoInfo => ({ id, width: 1200, height: 800, baselineEv: 0, asShot: { temp: 5200, tint: 8 }, autoWb: { temp: 4700, tint: -4 }, camToWork: null, xyzToCam: null, asShotMul: null, lens: null, filmSimulation: 'standard', noise: 0.004, exif: {} }) as unknown as PhotoInfo
const px = (level: PixelLevel, width: number, height: number): PixelSource => ({ level, width, height, data: new Uint16Array(width * height * 3) })
const jpeg = { format: 'jpeg', quality: 90, colorSpace: 'srgb', bits: 8, resize: { mode: 'none', value: 0, noUpscale: true }, sharpen: 'none', sharpenAmount: 'standard' } as unknown as ExportSettings

describe('engine', () => {
  it('leaves nothing on the GPU when a photo is left while its full size is still uploading', () => {
    const { state, canvas } = fakeCanvas(), e = new Engine(canvas), counts: number[] = []
    for (let i = 0; i < 4; i++) { e.setPhoto(info(`p${i}`), px('preview', 300, 200)); const step = e.beginSource(px('full', 1200, 800)); step(); step(); counts.push(state.live.size) }
    expect(new Set(counts).size).toBe(1)
    e.dispose()
    expect(state.live.size).toBe(0)
  })
  it('redraws every new brush stroke, however many brushed masks there are', () => {
    const { state, canvas } = fakeCanvas(), e = new Engine(canvas), view = { width: 300, height: 200, zoom: 0.25, cx: 0.5, cy: 0.5 }
    e.setPhoto(info('m'), px('preview', 300, 200))
    const stroke = (n: number) => ({ pts: Array.from({ length: n }, (_, i) => [0.1 + i * 0.02, 0.2, 1]).flat(), r: 0.05, feather: 0.5, flow: 1, erase: false })
    const edit = (n: number): EditParams => normalizeEdit({ masks: Array.from({ length: 14 }, (_, i) => ({ id: `m${i}`, name: '', enabled: true, invert: false, amount: 100, components: [{ id: `c${i}`, op: 'add', invert: false, shape: { type: 'brush', strokes: [stroke(i ? 3 : n)] } }], adjust: { exposure: 1 } })) } as never)
    const draws = (n: number) => { const from = state.draws; e.render(edit(n), view); return state.draws - from }
    draws(2)
    const still = draws(2)
    for (let n = 3; n < 8; n++) expect(draws(n)).toBeGreaterThan(still)
  })
  it('fails instead of handing out an empty picture when the graphics driver resets', async () => {
    const { state, canvas } = fakeCanvas(), e = new Engine(canvas)
    e.setPhoto({ ...info('x'), width: 3000, height: 200 }, px('preview', 300, 20)) // two tiles wide
    await expect(e.renderExport(defaultEdit(), jpeg, () => { state.lost = true })).rejects.toThrow('The graphics driver reset')
    state.lose()
    expect(() => e.renderToRGBA(defaultEdit(), 256)).toThrow('The graphics driver reset')
  })
})
