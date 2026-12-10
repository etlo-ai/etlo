import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import type { DashboardFilter } from '../shared/types.ts'
import { compileFilters, filterDefinitionProblems, normalizeFilterValues } from './filters.ts'

const filters: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
  {
    id: 'owner',
    label: 'Owner',
    type: 'select',
    multiple: true,
    options: 'select distinct owner from models.deals',
  },
  { id: 'stage', label: 'Stage', type: 'select', options: ['open', 'won'] },
  { id: 'q', label: 'Search', type: 'text' },
  { id: 'min', label: 'Minimum', type: 'number', default: 100 },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'week' },
]

const TODAY = parseDay('2026-10-22')!
const compile = (sql: string, values = {}) => compileFilters(sql, filters, values, TODAY)

describe('select exclude and (none) blank predicates', () => {
  test('accepts structured select defaults and rejects multi-value exclude on single-select', () => {
    expect(
      filterDefinitionProblems([
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          multiple: true,
          options: ['Ada', 'Bo'],
          default: { exclude: ['Bo'] },
        },
        {
          id: 'stage',
          label: 'Stage',
          type: 'select',
          options: ['open', 'won'],
          default: { exclude: ['won'] },
        },
        { id: 'blank', label: 'Blank', type: 'select', options: ['a'], default: [null] },
      ]),
    ).toEqual([])
    expect(
      filterDefinitionProblems([
        {
          id: 'stage',
          label: 'Stage',
          type: 'select',
          options: ['open', 'won'],
          default: { exclude: ['open', 'won'] },
        },
      ]),
    ).toEqual([expect.stringContaining('only one value allowed')])
  })

  test('normalizes single-select [null] distinct from cleared null, empty exclude to null, and rejects single-select multi-exclude', () => {
    expect(normalizeFilterValues(filters, { stage: null })).toEqual({ stage: null })
    expect(normalizeFilterValues(filters, { stage: [null] })).toEqual({ stage: [null] })
    expect(normalizeFilterValues(filters, { stage: 'null' })).toEqual({ stage: 'null' })
    expect(normalizeFilterValues(filters, { stage: '(none)' })).toEqual({ stage: '(none)' })
    expect(normalizeFilterValues(filters, { stage: { exclude: ['won'] } })).toEqual({
      stage: { exclude: ['won'] },
    })
    expect(normalizeFilterValues(filters, { stage: { exclude: [null] } })).toEqual({
      stage: { exclude: [null] },
    })
    expect(normalizeFilterValues(filters, { stage: { exclude: [] } })).toEqual({ stage: null })
    expect(normalizeFilterValues(filters, { owner: { exclude: ['Ada', null] } })).toEqual({
      owner: { exclude: ['Ada', null] },
    })
    expect(normalizeFilterValues(filters, { owner: [null] })).toEqual({ owner: [null] })
    expect(() => normalizeFilterValues(filters, { stage: { exclude: ['open', 'won'] } })).toThrow(
      'only one value allowed',
    )
    expect(() => normalizeFilterValues(filters, { stage: ['open', null] })).toThrow('only one value allowed')
  })

  test('compiles column-bound {{id: col}} select include/exclude and NULL combinations', () => {
    expect(compile('select 1 where true [[and {{owner: d.owner}}]]', { owner: [null] })).toMatchObject({
      sql: 'select 1 where true and d.owner IS NULL',
      params: {},
    })
    expect(compile('select 1 where true [[and {{stage: s}}]]', { stage: [null] })).toMatchObject({
      sql: 'select 1 where true and s IS NULL',
      params: {},
    })
    expect(compile('select 1 where true [[and {{stage: s}}]]', { stage: null })).toMatchObject({
      sql: 'select 1 where true ',
      params: {},
    })
    expect(compile('select 1 where true [[and {{owner: d.owner}}]]', { owner: ['Ada', null] })).toMatchObject(
      {
        sql: 'select 1 where true and (d.owner IN ($p1) OR d.owner IS NULL)',
        params: { p1: 'Ada' },
      },
    )
    expect(
      compile('select 1 where true [[and {{owner: d.owner}}]]', { owner: { exclude: ['Test'] } }),
    ).toMatchObject({
      sql: 'select 1 where true and (d.owner IS NULL OR d.owner NOT IN ($p1))',
      params: { p1: 'Test' },
    })
    expect(
      compile('select 1 where true [[and {{stage: s}}]]', { stage: { exclude: ['won'] } }),
    ).toMatchObject({
      sql: 'select 1 where true and (s IS NULL OR s <> $p1)',
      params: { p1: 'won' },
    })
    expect(
      compile('select 1 where true [[and {{owner: d.owner}}]]', { owner: { exclude: [null] } }),
    ).toMatchObject({
      sql: 'select 1 where true and d.owner IS NOT NULL',
      params: {},
    })
    expect(
      compile('select 1 where true [[and {{owner: d.owner}}]]', { owner: { exclude: ['Test', null] } }),
    ).toMatchObject({
      sql: 'select 1 where true and (d.owner IS NOT NULL AND d.owner NOT IN ($p1))',
      params: { p1: 'Test' },
    })
    expect(
      compile('select 1 where true [[and {{owner: d.owner}}]]', { owner: { exclude: [] } }),
    ).toMatchObject({
      sql: 'select 1 where true ',
      params: {},
    })
    expect(compile('select 1 where true [[and {{stage: s}}]]', { stage: 'null' })).toMatchObject({
      sql: 'select 1 where true and s = $p1',
      params: { p1: 'null' },
    })
    expect(compile('select 1 where true [[and {{stage: s}}]]', { stage: '(none)' })).toMatchObject({
      sql: 'select 1 where true and s = $p1',
      params: { p1: '(none)' },
    })
  })

  test('bare {{id}} refuses exclude and null values with a hint pointing to {{id: col}}', () => {
    expect(() => compile('select 1 where stage = {{stage}}', { stage: { exclude: ['won'] } })).toThrow(
      /{{stage: col}}|{{stage: column}}/i,
    )
    expect(() => compile('select 1 where owner in {{owner}}', { owner: { exclude: ['Ada'] } })).toThrow(
      /{{owner: col}}|{{owner: column}}/i,
    )
    expect(() => compile('select 1 where stage = {{stage}}', { stage: [null] })).toThrow(
      /{{stage: col}}|{{stage: column}}/i,
    )
    expect(() => compile('select 1 where owner in {{owner}}', { owner: ['Ada', null] })).toThrow(
      /{{owner: col}}|{{owner: column}}/i,
    )
  })
})

describe('text and number filter operators', () => {
  test('validates defaultOperator and structured defaults on text and number filter definitions', () => {
    expect(
      filterDefinitionProblems([
        { id: 'deal', label: 'Deal', type: 'text', defaultOperator: 'contains' },
        {
          id: 'name',
          label: 'Name',
          type: 'text',
          defaultOperator: 'starts_with',
          default: { op: 'contains', value: 'acme' },
        },
        { id: 'blank_text', label: 'Blank', type: 'text', default: { op: 'is_empty' } },
        { id: 'amount', label: 'Amount', type: 'number', defaultOperator: 'gte' },
        {
          id: 'range',
          label: 'Range',
          type: 'number',
          defaultOperator: 'between',
          default: { op: 'between', min: 100, max: 500 },
        },
        { id: 'non_empty_num', label: 'Has amount', type: 'number', default: { op: 'is_not_empty' } },
      ]),
    ).toEqual([])

    expect(
      filterDefinitionProblems([{ id: 'deal', label: 'Deal', type: 'text', defaultOperator: 'gte' }]),
    ).toEqual([expect.stringContaining('defaultOperator')])
    expect(
      filterDefinitionProblems([
        { id: 'amount', label: 'Amount', type: 'number', defaultOperator: 'contains' },
      ]),
    ).toEqual([expect.stringContaining('defaultOperator')])
    expect(
      filterDefinitionProblems([
        { id: 'stage', label: 'Stage', type: 'select', options: ['open'], defaultOperator: 'is' },
      ]),
    ).toEqual([expect.stringContaining('defaultOperator')])
    expect(
      filterDefinitionProblems([
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          default: { op: 'between', min: 500, max: 100 },
        },
      ]),
    ).toEqual([expect.stringContaining('min')])
  })

  test('normalizes text and number operator values and rejects malformed or inverted conditions', () => {
    expect(normalizeFilterValues(filters, { q: 'acme' })).toEqual({ q: 'acme' })
    expect(normalizeFilterValues(filters, { q: { op: 'contains', value: 'acme' } })).toEqual({
      q: { op: 'contains', value: 'acme' },
    })
    expect(normalizeFilterValues(filters, { q: { op: 'contains', value: '' } })).toEqual({ q: null })
    expect(normalizeFilterValues(filters, { q: { op: 'is_empty' } })).toEqual({ q: { op: 'is_empty' } })
    expect(normalizeFilterValues(filters, { q: { op: 'is_not_empty' } })).toEqual({
      q: { op: 'is_not_empty' },
    })

    expect(normalizeFilterValues(filters, { min: 250 })).toEqual({ min: 250 })
    expect(normalizeFilterValues(filters, { min: { op: 'gte', value: 5000 } })).toEqual({
      min: { op: 'gte', value: 5000 },
    })
    expect(normalizeFilterValues(filters, { min: { op: 'between', min: 100, max: 500 } })).toEqual({
      min: { op: 'between', min: 100, max: 500 },
    })
    expect(normalizeFilterValues(filters, { min: { op: 'between', min: 100, max: null } })).toEqual({
      min: { op: 'between', min: 100, max: null },
    })
    expect(normalizeFilterValues(filters, { min: { op: 'between', min: null, max: 500 } })).toEqual({
      min: { op: 'between', min: null, max: 500 },
    })
    expect(normalizeFilterValues(filters, { min: { op: 'between', min: null, max: null } })).toEqual({
      min: null,
    })
    expect(normalizeFilterValues(filters, { min: { op: 'is_empty' } })).toEqual({ min: { op: 'is_empty' } })

    expect(() => normalizeFilterValues(filters, { min: { op: 'between', min: 500, max: 100 } })).toThrow(
      /min.*max|greater/i,
    )
    expect(() => normalizeFilterValues(filters, { q: { op: 'is_empty', value: 'x' } as never })).toThrow()
    expect(() => normalizeFilterValues(filters, { min: { op: 'is_not_empty', value: 1 } as never })).toThrow()
    expect(() => normalizeFilterValues(filters, { q: { op: 'gte', value: 'x' } as never })).toThrow()
    expect(() => normalizeFilterValues(filters, { min: { op: 'contains', value: 5 } as never })).toThrow()
  })

  test('compiles column-bound {{id: col}} text and number operators including optional blocks', () => {
    expect(
      compile('select 1 where true [[and {{q: d.name}}]]', { q: { op: 'contains', value: '50%_\\a' } }),
    ).toMatchObject({
      sql: "select 1 where true and d.name ILIKE $p1 ESCAPE '\\'",
      params: { p1: '%50\\%\\_\\\\a%' },
    })
    expect(
      compile('select 1 where true [[and {{q: d.name}}]]', { q: { op: 'does_not_contain', value: 'test' } }),
    ).toMatchObject({
      sql: "select 1 where true and (d.name IS NULL OR d.name NOT ILIKE $p1 ESCAPE '\\')",
      params: { p1: '%test%' },
    })
    expect(
      compile('select 1 where true [[and {{q: d.name}}]]', { q: { op: 'starts_with', value: 'ac' } }),
    ).toMatchObject({
      sql: "select 1 where true and d.name ILIKE $p1 ESCAPE '\\'",
      params: { p1: 'ac%' },
    })
    expect(
      compile('select 1 where true [[and {{q: d.name}}]]', { q: { op: 'is_not', value: 'Acme' } }),
    ).toMatchObject({
      sql: 'select 1 where true and (d.name IS NULL OR d.name <> $p1)',
      params: { p1: 'Acme' },
    })
    expect(compile('select 1 where true [[and {{q: d.name}}]]', { q: { op: 'is_empty' } })).toMatchObject({
      sql: 'select 1 where true and d.name IS NULL',
      params: {},
    })
    expect(compile('select 1 where true [[and {{q: d.name}}]]', { q: { op: 'is_not_empty' } })).toMatchObject(
      {
        sql: 'select 1 where true and d.name IS NOT NULL',
        params: {},
      },
    )
    expect(
      compile('select 1 where true [[and {{min: d.amount}}]]', { min: { op: 'neq', value: 0 } }),
    ).toMatchObject({
      sql: 'select 1 where true and (d.amount IS NULL OR d.amount <> $p1)',
      params: { p1: 0 },
    })
    expect(
      compile('select 1 where true [[and {{min: d.amount}}]]', {
        min: { op: 'between', min: 100, max: 500 },
      }),
    ).toMatchObject({
      sql: 'select 1 where true and (d.amount >= $p1 AND d.amount <= $p2)',
      params: { p1: 100, p2: 500 },
    })
    expect(
      compile('select 1 where true [[and {{min: d.amount}}]]', {
        min: { op: 'between', min: null, max: null },
      }),
    ).toMatchObject({
      sql: 'select 1 where true ',
      params: {},
    })
  })

  test('bare {{id}} accepts plain scalars and refuses text/number operator objects with a hint to {{id: col}}', () => {
    expect(compile('select 1 where name = {{q}}', { q: 'Acme' })).toMatchObject({
      sql: 'select 1 where name = $p1',
      params: { p1: 'Acme' },
    })
    expect(compile('select 1 where amount >= {{min}}', { min: 250 })).toMatchObject({
      sql: 'select 1 where amount >= $p1',
      params: { p1: 250 },
    })
    expect(() => compile('select 1 where name = {{q}}', { q: { op: 'contains', value: 'Acme' } })).toThrow(
      /{{q: col}}|{{q: column}}/i,
    )
    expect(() => compile('select 1 where name = {{q}}', { q: { op: 'is', value: 'Acme' } })).toThrow(
      /{{q: col}}|{{q: column}}/i,
    )
    expect(() => compile('select 1 where name = {{q}}', { q: { op: 'is_empty' } })).toThrow(
      /{{q: col}}|{{q: column}}/i,
    )
    expect(() => compile('select 1 where amount >= {{min}}', { min: { op: 'gte', value: 250 } })).toThrow(
      /{{min: col}}|{{min: column}}/i,
    )
    expect(() =>
      compile('select 1 where amount >= {{min}}', { min: { op: 'between', min: 10, max: 20 } }),
    ).toThrow(/{{min: col}}|{{min: column}}/i)
  })
})
