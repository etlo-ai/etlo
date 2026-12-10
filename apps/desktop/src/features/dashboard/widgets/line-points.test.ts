import { describe, expect, test } from 'bun:test'
import { isolatedPointIndices } from '~/features/dashboard/widgets/line-points'

describe('isolatedPointIndices', () => {
  test('marks a single-row numeric value as isolated', () => {
    expect([...isolatedPointIndices([{ s0: 42 }], 's0')]).toEqual([0])
  })

  test('marks points surrounded by nulls or edges, and skips connected runs', () => {
    const rows = [
      { s0: 10 },
      { s0: null },
      { s0: 20 },
      { s0: 30 },
      { s0: null },
      { s0: 40 },
      { s0: undefined },
      { s0: 50 },
    ]
    expect([...isolatedPointIndices(rows, 's0')]).toEqual([0, 5, 7])
  })

  test('ignores null, undefined, NaN and non-numeric values', () => {
    const rows = [{ s0: null }, { s0: Number.NaN }, { s0: 'bad' }, { s0: undefined }]
    expect([...isolatedPointIndices(rows, 's0')]).toEqual([])
  })

  test('returns empty set when all points belong to a connected line', () => {
    const rows = [{ s0: 1 }, { s0: 2 }, { s0: 3 }]
    expect([...isolatedPointIndices(rows, 's0')]).toEqual([])
  })
})
