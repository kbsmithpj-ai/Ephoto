import type { LookLut } from '../engine/types'
import type { V3 } from '../engine/math'
import { app3, clamp, SRGB_TO_WORK, srgbDecode, srgbEncode, WORK_TO_OUT } from '../engine/math'
import { compressGamut, sampleLattice } from './color'

export interface Cube { title: string | null; size1d: number; data1d: Float32Array | null; size3d: number; data3d: Float32Array | null; min: V3; max: V3; /** domain of the 3D part when a shaper precedes it */ min3d: V3; max3d: V3 }

const all = (x: number): V3 => [x, x, x]
const MAX_3D = 65, MAX_1D = 65536

/** Tolerant .cube reader (Adobe/Iridas 1.0 and Resolve 1D shaper + 3D). Throws a plain sentence on anything unusable. */
export function parseCube(text: string): Cube {
  let title: string | null = null, size1d = 0, size3d = 0
  let min: V3 = [0, 0, 0], max: V3 = [1, 1, 1], range1: [number, number] | null = null, range3: [number, number] | null = null
  const rows: number[] = []
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].replace(/#.*$/, '').trim()
    if (!line) continue
    const bad = () => new Error(`This .cube file has a line Ephoto can’t read (line ${n + 1})`)
    const key = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line)?.[0].toUpperCase()
    if (key && !/^(NAN|INF)/.test(key)) {
      const rest = line.slice(key.length).trim(), nums = rest.split(/[\s,]+/).map(Number)
      const size = () => { if (!Number.isInteger(nums[0]) || nums[0] < 2) throw bad(); return nums[0] }
      const first = (n: number, v = nums) => { v = v.slice(0, n); if (v.length < n || !v.every(Number.isFinite)) throw bad(); return v }
      const three = () => first(3, nums.length === 1 ? all(nums[0]) : nums) as V3, two = () => first(2) as [number, number]
      if (key === 'TITLE') title = rest.replace(/^["']|["']$/g, '').trim() || null
      else if (key === 'LUT_3D_SIZE') size3d = size()
      else if (key === 'LUT_1D_SIZE') size1d = size()
      else if (key === 'DOMAIN_MIN') min = three()
      else if (key === 'DOMAIN_MAX') max = three()
      else if (key === 'LUT_1D_INPUT_RANGE') range1 = two()
      else if (key === 'LUT_3D_INPUT_RANGE') range3 = two()
      // other keywords are vendor extras: ignore
      continue
    }
    const v = line.split(/[\s,;]+/).map(Number)
    if (v.length < 3 || !v.slice(0, 3).every(Number.isFinite)) throw bad()
    rows.push(v[0], v[1], v[2])
  }
  if (!size1d && !size3d) throw new Error('This doesn’t look like a .cube file: it has no LUT_1D_SIZE or LUT_3D_SIZE')
  if (size3d > MAX_3D) throw new Error(`This LUT is ${size3d}³. Ephoto reads 3D LUTs up to ${MAX_3D}³`)
  if (size1d > MAX_1D) throw new Error('This 1D LUT is too large to read')
  const want = size1d + size3d ** 3, got = rows.length / 3
  if (got < want) throw new Error(`This .cube file is incomplete: ${got} of ${want} rows`)
  if (got > want) throw new Error(`This .cube file has ${got} rows but its size calls for ${want}`)
  const min3d: V3 = range3 ? all(range3[0]) : size1d ? [0, 0, 0] : min
  const max3d: V3 = range3 ? all(range3[1]) : size1d ? [1, 1, 1] : max
  if (range1) { min = all(range1[0]); max = all(range1[1]) }
  if ([0, 1, 2].some((i) => !(max[i] > min[i]) || !(max3d[i] > min3d[i]))) throw new Error('This .cube file has an empty input range')
  return {
    title, size1d, size3d, min, max, min3d, max3d,
    data1d: size1d ? Float32Array.from(rows.slice(0, size1d * 3)) : null,
    data3d: size3d ? Float32Array.from(rows.slice(size1d * 3)) : null,
  }
}

/** Evaluate the LUT for a display-encoded colour. Mutates and returns v. */
export function evalCube(c: Cube, v: V3): V3 {
  if (c.data1d) {
    const n = c.size1d - 1
    for (let i = 0; i < 3; i++) {
      const x = clamp((v[i] - c.min[i]) / (c.max[i] - c.min[i]), 0, 1) * n, k = Math.min(n - 1, Math.floor(x))
      const a = c.data1d[k * 3 + i]
      v[i] = a + (c.data1d[k * 3 + 3 + i] - a) * (x - k)
    }
  }
  if (c.data3d) {
    const [r, g, b] = v.map((x, i) => (x - c.min3d[i]) / (c.max3d[i] - c.min3d[i]))
    sampleLattice(c.data3d, c.size3d, r, g, b, v)
  }
  return v
}

const SRGB_LUMA: V3 = [0.2126, 0.7152, 0.0722]
/** The user's LUT expects a finished sRGB picture, so run it on the output of the base look. */
export function composeCube(c: Cube, base: LookLut): LookLut {
  const src = base.data, data = new Float32Array(src.length)
  let mono = true
  for (let i = 0; i < src.length; i += 3) {
    const srgb = compressGamut(app3(WORK_TO_OUT.srgb, [src[i], src[i + 1], src[i + 2]].map(srgbDecode)), SRGB_LUMA, 0.85)
    const v = evalCube(c, srgb.map(srgbEncode) as V3).map((x) => srgbDecode(clamp(x, 0, 1)))
    data.set(app3(SRGB_TO_WORK, v).map((x) => srgbEncode(clamp(x, 0, 1))), i)
    if (Math.max(...v) - Math.min(...v) > 0.004) mono = false
  }
  return { size: base.size, data, mono }
}
