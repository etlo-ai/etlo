import { describe, expect, test } from 'bun:test'
import { kindOf } from './query-result.ts'

describe('kindOf', () => {
  test('classifies scalar numeric, string, boolean, date, and timestamp DuckDB types', () => {
    expect(kindOf('INTEGER')).toBe('number')
    expect(kindOf('BIGINT')).toBe('number')
    expect(kindOf('DOUBLE')).toBe('number')
    expect(kindOf('DECIMAL(10,2)')).toBe('number')
    expect(kindOf('VARCHAR')).toBe('string')
    expect(kindOf('BOOLEAN')).toBe('boolean')
    expect(kindOf('DATE')).toBe('date')
    expect(kindOf('TIMESTAMP')).toBe('timestamp')
    expect(kindOf('TIMESTAMP WITH TIME ZONE')).toBe('timestamp')
    expect(kindOf('BLOB')).toBe('other')
  })

  test('classifies list and array types as other instead of scalar numbers', () => {
    expect(kindOf('INTEGER[]')).toBe('other')
    expect(kindOf('DOUBLE[]')).toBe('other')
    expect(kindOf('DECIMAL(10,2)[]')).toBe('other')
    expect(kindOf('INTEGER[3]')).toBe('other')
    expect(kindOf('VARCHAR[]')).toBe('other')
  })
})
