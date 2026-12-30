import { describe, expect, it } from 'vitest'
import type { Photo } from '../types/models'
import { pickSource, sameScene } from './apply'

const at = (t: string | null, camera = 'X-T3') => ({ takenAt: t && `2026-05-01T${t}:00`, camera }) as Photo
const lib = (o: Record<string, Photo>) => new Map(Object.entries(o).map(([id, p]) => [id, { ...p, id }]))

describe('sameScene', () => {
  const photos = lib({ a: at('10:00'), b: at('10:08'), c: at('10:16'), d: at('10:40'), e: at('10:09', 'X100V'), f: at(null) })
  it('follows shots until a long pause, on one camera', () => {
    expect(sameScene('b', ['f', 'e', 'd', 'c', 'b', 'a'], photos)).toEqual(['c', 'a'])
    expect(sameScene('d', ['a', 'b', 'c', 'd'], photos)).toEqual([])
  })
  it('works for a photo that is filtered out, and finds nothing without a date', () => {
    expect(sameScene('a', ['b', 'c'], photos)).toEqual(['b', 'c'])
    expect(sameScene('f', ['a', 'f'], photos)).toEqual([]); expect(sameScene('gone', ['a'], photos)).toEqual([])
  })
})

describe('pickSource', () => {
  const edited = (...v: string[]) => (id: string) => v.includes(id)
  it('takes the highlighted photo when it is edited, else the edited one of the selection', () => {
    expect(pickSource(['a', 'b'], 'b', edited('a', 'b'))).toBe('b')
    expect(pickSource(['a', 'b'], 'b', edited('a'))).toBe('a')
    expect(pickSource(['a', 'b'], 'b', edited())).toBe('b')
    expect(pickSource(['a', 'b'], 'x', edited('x'))).toBe('a')
  })
})
