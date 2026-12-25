/** Browser side of the visual regression harness (see run.mjs). Not part of the app bundle. */
import { createEngine } from '../index'
import type { EngineX, RenderOptions, ViewState } from '../index'
import * as M from '../math'
import type { DeepPartial, EditParams } from '../../types/edits'
import { normalizeEdit } from '../../types/edits'
import type { PhotoInfo, PixelLevel, PixelSource } from '../../types/models'
import { getLookLut } from '../../looks'

export interface Shot { label?: string; edit?: DeepPartial<EditParams>; /** thumbnail render at this long edge, else a canvas view */ long?: number; view?: Partial<ViewState>; opts?: RenderOptions }
const infos = new Map<string, PhotoInfo & { levels: Record<string, [number, number]> }>()
const canvas = document.createElement('canvas')
document.body.append(canvas)
let e: EngineX | null = null, cur = ''

export const H = {
  M, normalizeEdit,
  get engine(): EngineX { if (!e) { e = createEngine(canvas); e.setLookResolver(getLookLut) } return e },
  async info(name: string) { let i = infos.get(name); if (!i) infos.set(name, (i = await (await fetch(`/px/${name}.json`)).json())); return i! },
  async pixels(name: string, level: PixelLevel): Promise<PixelSource> { const i = await H.info(name), [w, h] = i.levels[level]; return { level, width: w, height: h, data: new Uint16Array(await (await fetch(`/px/${name}.${level}.bin`)).arrayBuffer()) } },
  async load(name: string, level: PixelLevel = 'preview', patch: Partial<PhotoInfo> = {}) {
    const key = name + level + JSON.stringify(patch)
    if (key === cur) return
    H.engine.setPhoto({ ...(await H.info(name)), ...patch }, await H.pixels(name, level)); cur = key
  },
  /** synthetic photo from f(x 0..1, y 0..1) -> linear rgb */
  synth(w: number, h: number, f: (x: number, y: number) => number[], patch: Partial<PhotoInfo> = {}) {
    const d = new Uint16Array(w * h * 3)
    for (let y = 0, o = 0; y < h; y++) for (let x = 0; x < w; x++) for (const v of f((x + 0.5) / w, (y + 0.5) / h)) d[o++] = M.toHalf(v)
    const I = [1, 0, 0, 0, 1, 0, 0, 0, 1]
    H.engine.setPhoto({ id: 's', width: w, height: h, baselineEv: 0, asShot: { temp: 5500, tint: 0 }, autoWb: { temp: 5500, tint: 0 }, camToWork: I, xyzToCam: M.XYZ_TO_WORK, asShotMul: [1, 1, 1], filmSimulation: 'standard', dynamicRange: null, lens: null, noise: 0.003, exif: {}, ...patch }, { level: 'full', width: w, height: h, data: d }); cur = 'synth'
  },
  draw(s: Shot): HTMLCanvasElement {
    const c = document.createElement('canvas'), x = c.getContext('2d')!, edit = normalizeEdit(s.edit ?? {})
    if (s.long) { const r = H.engine.renderToRGBA(edit, s.long); c.width = r.width; c.height = r.height; x.putImageData(new ImageData(r.data as unknown as Uint8ClampedArray<ArrayBuffer>, r.width, r.height), 0, 0) }
    else {
      const v = { width: 900, height: 600, zoom: 0, cx: 0.5, cy: 0.5, ...s.view }
      if (!v.zoom) { const o = H.engine.outputSize(edit, s.opts); v.zoom = Math.min(v.width / o.width, v.height / o.height) }
      H.engine.render(edit, v, s.opts); c.width = v.width; c.height = v.height; x.fillStyle = '#333'; x.fillRect(0, 0, v.width, v.height); x.drawImage(canvas, 0, 0)
    }
    const err = (canvas.getContext('webgl2') as WebGL2RenderingContext).getError()
    if (err) throw new Error(`GL error ${err} in ${s.label}`)
    if (s.label) { x.font = '14px sans-serif'; x.fillStyle = '#000a'; x.fillRect(0, 0, x.measureText(s.label).width + 10, 20); x.fillStyle = '#fff'; x.fillText(s.label, 5, 15) }
    return c
  },
  sheet(shots: Shot[], cols = 3): string {
    const cs = shots.map(H.draw), w = Math.max(...cs.map((c) => c.width)), h = Math.max(...cs.map((c) => c.height)), o = document.createElement('canvas')
    o.width = w * Math.min(cols, cs.length); o.height = h * Math.ceil(cs.length / cols)
    const x = o.getContext('2d')!
    cs.forEach((c, i) => x.drawImage(c, (i % cols) * w, Math.floor(i / cols) * h))
    return o.toDataURL('image/png')
  },
}
;(window as unknown as { H: typeof H }).H = H
