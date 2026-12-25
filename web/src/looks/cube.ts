import type { LookLut } from '../engine/types'
import type { Vec3 } from './color'
import { apply3, compressGamut, REC2020_TO_SRGB, sampleLattice, SRGB_TO_REC2020, srgbDecode, srgbEncode } from './color'

export interface Cube { title: string | null; size1d: number; data1d: Float32Array | null; size3d: number; data3d: Float32Array | null; min: Vec3; max: Vec3; /** domain of the 3D part when a shaper precedes it */ min3d: Vec3; max3d: Vec3 }

const MAX_3D = 65, MAX_1D = 65536

/** Tolerant .cube reader (Adobe/Iridas 1.0 and Resolve 1D shaper + 3D). Throws a plain sentence on anything unusable. */
export function parseCube(text: string): Cube {
  let title: string | null = null, size1d = 0, size3d = 0
  let min: Vec3 = [0, 0, 0], max: Vec3 = [1, 1, 1], range1: [number, number] | null = null, range3: [number, number] | null = null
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
      const three = (): Vec3 => { const v = nums.length === 1 ? [nums[0], nums[0], nums[0]] : nums.slice(0, 3); if (v.length < 3 || v.some((x) => !Number.isFinite(x))) throw bad(); return v as Vec3 }
      const two = (): [number, number] => { if (nums.length < 2 || !Number.isFinite(nums[0]) || !Number.isFinite(nums[1])) throw bad(); return [nums[0], nums[1]] }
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
  const min3d: Vec3 = range3 ? [range3[0], range3[0], range3[0]] : size1d ? [0, 0, 0] : min
  const max3d: Vec3 = range3 ? [range3[1], range3[1], range3[1]] : size1d ? [1, 1, 1] : max
  if (range1) { min = [range1[0], range1[0], range1[0]]; max = [range1[1], range1[1], range1[1]] }
  if ([0, 1, 2].some((i) => !(max[i] > min[i]) || !(max3d[i] > min3d[i]))) throw new Error('This .cube file has an empty input range')
  return {
    title, size1d, size3d, min, max, min3d, max3d,
    data1d: size1d ? Float32Array.from(rows.slice(0, size1d * 3)) : null,
    data3d: size3d ? Float32Array.from(rows.slice(size1d * 3)) : null,
  }
}

/** Evaluate the LUT for a display-encoded colour. Mutates and returns v. */
export function evalCube(c: Cube, v: Vec3): Vec3 {
  if (c.data1d) {
    const n = c.size1d - 1
    for (let i = 0; i < 3; i++) {
      const x = Math.min(1, Math.max(0, (v[i] - c.min[i]) / (c.max[i] - c.min[i]))) * n, k = Math.min(n - 1, Math.floor(x))
      const a = c.data1d[k * 3 + i]
      v[i] = a + (c.data1d[k * 3 + 3 + i] - a) * (x - k)
    }
  }
  if (c.data3d) {
    const [lo, hi] = [c.min3d, c.max3d]
    sampleLattice(c.data3d, c.size3d, (v[0] - lo[0]) / (hi[0] - lo[0]), (v[1] - lo[1]) / (hi[1] - lo[1]), (v[2] - lo[2]) / (hi[2] - lo[2]), v)
  }
  return v
}

const SRGB_LUMA: Vec3 = [0.2126, 0.7152, 0.0722]
/** The user's LUT expects a finished sRGB picture, so run it on the output of the base look. */
export function composeCube(c: Cube, base: LookLut): LookLut {
  const src = base.data, data = new Float32Array(src.length)
  let mono = true
  for (let i = 0; i < src.length; i += 3) {
    let v = compressGamut(apply3(REC2020_TO_SRGB, [srgbDecode(src[i]), srgbDecode(src[i + 1]), srgbDecode(src[i + 2])]), SRGB_LUMA, 0.85)
    v = evalCube(c, [srgbEncode(v[0]), srgbEncode(v[1]), srgbEncode(v[2])])
    for (let k = 0; k < 3; k++) v[k] = srgbDecode(Math.min(1, Math.max(0, v[k])))
    const o = apply3(SRGB_TO_REC2020, v)
    for (let k = 0; k < 3; k++) data[i + k] = srgbEncode(Math.min(1, Math.max(0, o[k])))
    if (mono && Math.max(v[0], v[1], v[2]) - Math.min(v[0], v[1], v[2]) > 0.004) mono = false
  }
  return { size: base.size, data, mono }
}
