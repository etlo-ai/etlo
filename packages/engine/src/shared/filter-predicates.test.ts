import { describe, expect, test } from 'bun:test'
import {
  compileFilterPredicate,
  escapeLikePattern,
  isFilterCondition,
  isSelectExcludeValue,
  type FilterPredicate,
} from './filter-predicates.ts'
import type { QueryParam, QueryParams } from './query-params.ts'

function compile(columnExpr: string, predicate: FilterPredicate) {
  const params: QueryParams = {}
  let count = 0
  const bind = (value: QueryParam) => {
    const name = `p${++count}`
    params[name] = value
    return `$${name}`
  }
  const sql = compileFilterPredicate(columnExpr, predicate, bind)
  return { sql, params }
}

describe('isSelectExcludeValue', () => {
  test('recognizes { exclude: [...] } objects and rejects primitives, arrays, and unrelated objects', () => {
    expect(isSelectExcludeValue({ exclude: ['Test'] })).toBe(true)
    expect(isSelectExcludeValue({ exclude: [null] })).toBe(true)
    expect(isSelectExcludeValue({ exclude: [] })).toBe(true)
    expect(isSelectExcludeValue(null)).toBe(false)
    expect(isSelectExcludeValue('Test')).toBe(false)
    expect(isSelectExcludeValue(['Test'])).toBe(false)
    expect(isSelectExcludeValue({ include: ['Test'] })).toBe(false)
    expect(isSelectExcludeValue({ exclude: 'Test' })).toBe(false)
  })
})

describe('compileFilterPredicate', () => {
  test('compiles include predicates for single, list, null, mixed, and literal "null"/"(none)" values', () => {
    expect(compile('region', { kind: 'in', values: ['EMEA'] })).toEqual({
      sql: 'region = $p1',
      params: { p1: 'EMEA' },
    })
    expect(compile('d.owner', { kind: 'in', values: ['Ada'], preferIn: true })).toEqual({
      sql: 'd.owner IN ($p1)',
      params: { p1: 'Ada' },
    })
    expect(compile('region', { kind: 'in', values: ['EMEA', 'APAC'] })).toEqual({
      sql: 'region IN ($p1, $p2)',
      params: { p1: 'EMEA', p2: 'APAC' },
    })
    expect(compile('region', { kind: 'in', values: [null] })).toEqual({
      sql: 'region IS NULL',
      params: {},
    })
    expect(compile('region', { kind: 'in', values: ['EMEA', null] })).toEqual({
      sql: '(region = $p1 OR region IS NULL)',
      params: { p1: 'EMEA' },
    })
    expect(compile('region', { kind: 'in', values: ['EMEA', 'APAC', null] })).toEqual({
      sql: '(region IN ($p1, $p2) OR region IS NULL)',
      params: { p1: 'EMEA', p2: 'APAC' },
    })
    expect(compile('region', { kind: 'in', values: ['null', '(none)'] })).toEqual({
      sql: 'region IN ($p1, $p2)',
      params: { p1: 'null', p2: '(none)' },
    })
  })

  test('compiles exclude predicates preserving NULLs unless null is explicitly excluded', () => {
    expect(compile('region', { kind: 'exclude', values: ['Test'] })).toEqual({
      sql: '(region IS NULL OR region <> $p1)',
      params: { p1: 'Test' },
    })
    expect(compile('region', { kind: 'exclude', values: ['Test'], preferIn: true })).toEqual({
      sql: '(region IS NULL OR region NOT IN ($p1))',
      params: { p1: 'Test' },
    })
    expect(compile('region', { kind: 'exclude', values: ['Test', 'Internal'] })).toEqual({
      sql: '(region IS NULL OR region NOT IN ($p1, $p2))',
      params: { p1: 'Test', p2: 'Internal' },
    })
    expect(compile('region', { kind: 'exclude', values: [null] })).toEqual({
      sql: 'region IS NOT NULL',
      params: {},
    })
    expect(compile('region', { kind: 'exclude', values: ['Test', null] })).toEqual({
      sql: '(region IS NOT NULL AND region <> $p1)',
      params: { p1: 'Test' },
    })
    expect(compile('region', { kind: 'exclude', values: ['Test', 'Internal', null] })).toEqual({
      sql: '(region IS NOT NULL AND region NOT IN ($p1, $p2))',
      params: { p1: 'Test', p2: 'Internal' },
    })
  })

  test('escapes %, _, and \\ in LIKE patterns', () => {
    expect(escapeLikePattern('100%_a\\b')).toBe('100\\%\\_a\\\\b')
    expect(escapeLikePattern('acme')).toBe('acme')
  })

  test('recognizes structured operator conditions with isFilterCondition', () => {
    expect(isFilterCondition({ op: 'contains', value: 'acme' })).toBe(true)
    expect(isFilterCondition({ op: 'between', min: 10, max: 20 })).toBe(true)
    expect(isFilterCondition({ op: 'is_empty' })).toBe(true)
    expect(isFilterCondition({ exclude: ['a'] })).toBe(false)
    expect(isFilterCondition('acme')).toBe(false)
    expect(isFilterCondition(42)).toBe(false)
    expect(isFilterCondition(null)).toBe(false)
    expect(isFilterCondition(['a'])).toBe(false)
  })

  test('compiles text operators with ILIKE escaping and NULL preservation on negative ops', () => {
    expect(compile('d.name', { kind: 'text', op: 'is', value: 'Acme' })).toEqual({
      sql: 'd.name = $p1',
      params: { p1: 'Acme' },
    })
    expect(compile('d.name', { kind: 'text', op: 'is_not', value: 'Acme' })).toEqual({
      sql: '(d.name IS NULL OR d.name <> $p1)',
      params: { p1: 'Acme' },
    })
    expect(compile('d.name', { kind: 'text', op: 'contains', value: '50%_\\x' })).toEqual({
      sql: "d.name ILIKE $p1 ESCAPE '\\'",
      params: { p1: '%50\\%\\_\\\\x%' },
    })
    expect(compile('d.name', { kind: 'text', op: 'does_not_contain', value: 'test_1%' })).toEqual({
      sql: "(d.name IS NULL OR d.name NOT ILIKE $p1 ESCAPE '\\')",
      params: { p1: '%test\\_1\\%%' },
    })
    expect(compile('d.name', { kind: 'text', op: 'starts_with', value: 'ac_me\\1' })).toEqual({
      sql: "d.name ILIKE $p1 ESCAPE '\\'",
      params: { p1: 'ac\\_me\\\\1%' },
    })
  })

  test('compiles number operators, inclusive/open-ended between, and unary empty checks', () => {
    expect(compile('amount', { kind: 'number', op: 'eq', value: 100 })).toEqual({
      sql: 'amount = $p1',
      params: { p1: 100 },
    })
    expect(compile('amount', { kind: 'number', op: 'neq', value: 100 })).toEqual({
      sql: '(amount IS NULL OR amount <> $p1)',
      params: { p1: 100 },
    })
    expect(compile('amount', { kind: 'number', op: 'gt', value: 100 })).toEqual({
      sql: 'amount > $p1',
      params: { p1: 100 },
    })
    expect(compile('amount', { kind: 'number', op: 'gte', value: 100 })).toEqual({
      sql: 'amount >= $p1',
      params: { p1: 100 },
    })
    expect(compile('amount', { kind: 'number', op: 'lt', value: 100 })).toEqual({
      sql: 'amount < $p1',
      params: { p1: 100 },
    })
    expect(compile('amount', { kind: 'number', op: 'lte', value: 100 })).toEqual({
      sql: 'amount <= $p1',
      params: { p1: 100 },
    })
    expect(compile('amount', { kind: 'between', min: 100, max: 500 })).toEqual({
      sql: '(amount >= $p1 AND amount <= $p2)',
      params: { p1: 100, p2: 500 },
    })
    expect(compile('amount', { kind: 'between', min: 100, max: null })).toEqual({
      sql: 'amount >= $p1',
      params: { p1: 100 },
    })
    expect(compile('amount', { kind: 'between', min: null, max: 500 })).toEqual({
      sql: 'amount <= $p1',
      params: { p1: 500 },
    })
    expect(compile('amount', { kind: 'between', min: null, max: null })).toEqual({
      sql: 'TRUE',
      params: {},
    })
    expect(compile('amount', { kind: 'is_empty' })).toEqual({
      sql: 'amount IS NULL',
      params: {},
    })
    expect(compile('amount', { kind: 'is_not_empty' })).toEqual({
      sql: 'amount IS NOT NULL',
      params: {},
    })
  })

  test('refuses unknown or Object.prototype operators in text and number predicates instead of interpolating undefined', () => {
    for (const badOp of ['toString', 'constructor', '__proto__', 'typo', 'contains']) {
      expect(() => compile('amount', { kind: 'number', op: badOp as never, value: 10 })).toThrow(
        /unknown number filter operator/i,
      )
    }
    for (const badOp of ['toString', 'constructor', '__proto__', 'typo', 'gte']) {
      expect(() => compile('name', { kind: 'text', op: badOp as never, value: 'acme' })).toThrow(
        /unknown text filter operator/i,
      )
    }
  })
})
