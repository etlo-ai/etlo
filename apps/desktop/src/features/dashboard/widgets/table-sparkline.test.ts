import { describe, expect, test } from 'bun:test'
import {
  canSparklineColumn,
  parseSparklineValues,
  sparklineGeometry,
  sparklineStats,
} from './table-sparkline'

describe('parseSparklineValues', () => {
  test('parses JS arrays of finite numbers and skips nulls inside nullable lists', () => {
    expect(parseSparklineValues([10, 20, 30])).toEqual([10, 20, 30])
    expect(parseSparklineValues([42])).toEqual([42])
    expect(parseSparklineValues([1, null, 3.5])).toEqual([1, 3.5])
    expect(parseSparklineValues(['1.25', '2.50'])).toEqual([1.25, 2.5])
    expect(parseSparklineValues(['1', '2'])).toEqual([1, 2])
    expect(parseSparklineValues(['1.25', null, ' 3.75 '])).toEqual([1.25, 3.75])
    expect(parseSparklineValues([])).toBeNull()
    expect(parseSparklineValues([null, null])).toBeNull()
    expect(parseSparklineValues([1, Number.NaN, 3])).toBeNull()
    expect(parseSparklineValues(['a', 'b'])).toBeNull()
    expect(parseSparklineValues(['abc', '1'])).toBeNull()
    expect(parseSparklineValues(['', '1'])).toBeNull()
  })

  test('parses JSON array strings', () => {
    expect(parseSparklineValues('[1, 2.5, -3]')).toEqual([1, 2.5, -3])
    expect(parseSparklineValues('["1.25", "2.50"]')).toEqual([1.25, 2.5])
    expect(parseSparklineValues('  [5]  ')).toEqual([5])
    expect(parseSparklineValues('[1, null, 4]')).toEqual([1, 4])
    expect(parseSparklineValues('[]')).toBeNull()
    expect(parseSparklineValues('["a", "b"]')).toBeNull()
    expect(parseSparklineValues('["abc", "1"]')).toBeNull()
    expect(parseSparklineValues('[1, 2')).toBeNull()
  })

  test('parses comma-separated numeric strings with at least two values', () => {
    expect(parseSparklineValues('1, 2.5, 3')).toEqual([1, 2.5, 3])
    expect(parseSparklineValues('-10,0,10')).toEqual([-10, 0, 10])
    expect(parseSparklineValues('42')).toBeNull()
    expect(parseSparklineValues('1, ')).toBeNull()
    expect(parseSparklineValues('1, abc, 3')).toBeNull()
    expect(parseSparklineValues('')).toBeNull()
  })

  test('rejects scalar numbers, nulls, booleans, and objects', () => {
    expect(parseSparklineValues(null)).toBeNull()
    expect(parseSparklineValues(undefined)).toBeNull()
    expect(parseSparklineValues(42)).toBeNull()
    expect(parseSparklineValues(true)).toBeNull()
    expect(parseSparklineValues({ a: 1 })).toBeNull()
  })
})

describe('sparklineStats', () => {
  test('computes start, end, min, max, and count', () => {
    expect(sparklineStats([10, 4, 25, 18])).toEqual({ start: 10, end: 18, min: 4, max: 25, count: 4 })
    expect(sparklineStats([7])).toEqual({ start: 7, end: 7, min: 7, max: 7, count: 1 })
    expect(sparklineStats([])).toBeNull()
  })
})

describe('sparklineGeometry', () => {
  test('returns null for empty series and a centered point for a single value', () => {
    expect(sparklineGeometry([], 64, 20, 2)).toBeNull()
    expect(sparklineGeometry([42], 64, 20, 2)).toEqual({
      points: [{ x: 32, y: 10 }],
      path: '',
      end: { x: 32, y: 10 },
    })
  })

  test('draws a centered flat line when all values are equal', () => {
    const geom = sparklineGeometry([5, 5, 5], 64, 20, 2)
    expect(geom).toEqual({
      points: [
        { x: 2, y: 10 },
        { x: 32, y: 10 },
        { x: 62, y: 10 },
      ],
      path: 'M2 10 L32 10 L62 10',
      end: { x: 62, y: 10 },
    })
  })

  test('scales y from min at bottom padding to max at top padding', () => {
    const geom = sparklineGeometry([0, 50, 100], 64, 20, 2)
    expect(geom).toEqual({
      points: [
        { x: 2, y: 18 },
        { x: 32, y: 10 },
        { x: 62, y: 2 },
      ],
      path: 'M2 18 L32 10 L62 2',
      end: { x: 62, y: 2 },
    })
  })
})

describe('canSparklineColumn', () => {
  test('accepts columns already styled as sparkline, DuckDB list types, or rows with parseable arrays', () => {
    expect(canSparklineColumn({ name: 'trend', type: 'VARCHAR' }, 'sparkline', [])).toBe(true)
    expect(canSparklineColumn({ name: 'trend', type: 'DOUBLE[]' }, undefined, [])).toBe(true)
    expect(canSparklineColumn({ name: 'trend', type: 'VARCHAR' }, undefined, [{ trend: '1, 2, 3' }])).toBe(
      true,
    )
    expect(
      canSparklineColumn({ name: 'trend', type: 'VARCHAR' }, undefined, [
        { trend: null },
        { trend: '[4,5]' },
      ]),
    ).toBe(true)
    expect(
      canSparklineColumn({ name: 'owner', type: 'VARCHAR' }, undefined, [
        { owner: 'Alice' },
        { owner: '42' },
      ]),
    ).toBe(false)
  })
})
