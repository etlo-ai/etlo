import { describe, expect, test } from 'bun:test'
import { readDashboardFile, withInferredBlockClock } from './dashboard-file.ts'

describe('filter default and defaultOperator schema validation', () => {
  const parseFilters = (filters: unknown[]) =>
    readDashboardFile(JSON.stringify({ id: 'd', title: 'D', filters, blocks: [] }))

  test('accepts valid defaults and defaultOperator values matching filter type and multiple', () => {
    const read = parseFilters([
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
      { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'APAC'], default: 'EMEA' },
      { id: 'single_blank', label: 'Single blank', type: 'select', options: ['EMEA'], default: [null] },
      {
        id: 'single_excl',
        label: 'Single exclude',
        type: 'select',
        options: ['EMEA'],
        default: { exclude: ['EMEA'] },
      },
      {
        id: 'multi_excl',
        label: 'Multi exclude',
        type: 'select',
        multiple: true,
        options: ['EMEA', 'APAC'],
        default: { exclude: ['EMEA', null] },
      },
      {
        id: 'name',
        label: 'Name',
        type: 'text',
        defaultOperator: 'contains',
        default: { op: 'contains', value: 'acme' },
      },
      { id: 'notes', label: 'Notes', type: 'text', default: { op: 'is_not_empty' } },
      {
        id: 'amount',
        label: 'Amount',
        type: 'number',
        defaultOperator: 'between',
        default: { op: 'between', min: 100, max: 500 },
      },
      {
        id: 'min_amt',
        label: 'Min',
        type: 'number',
        defaultOperator: 'gte',
        default: { op: 'gte', value: 50 },
      },
      { id: 'open_min', label: 'Open min', type: 'number', default: { op: 'between', min: 10, max: null } },
      { id: 'empty_num', label: 'Empty num', type: 'number', default: { op: 'is_empty' } },
    ])

    expect('dashboard' in read).toBe(true)
  })

  test('rejects unknown ops, mixed/partial objects, wrong defaultOperator, cross-type defaults, multi-item single-select, and invalid between bounds', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['unknown text default op', { id: 'q', label: 'Q', type: 'text', default: { op: 'typo', value: 'a' } }],
      [
        'prototype op on text default',
        { id: 'q', label: 'Q', type: 'text', default: { op: 'toString', value: 'a' } },
      ],
      [
        'prototype op on number default',
        { id: 'n', label: 'N', type: 'number', default: { op: 'toString', value: 1 } },
      ],
      ['unknown defaultOperator', { id: 'q', label: 'Q', type: 'text', defaultOperator: 'typo' }],
      ['prototype defaultOperator', { id: 'q', label: 'Q', type: 'text', defaultOperator: 'toString' }],
      [
        'text defaultOperator on number',
        { id: 'n', label: 'N', type: 'number', defaultOperator: 'contains' },
      ],
      ['number defaultOperator on text', { id: 'q', label: 'Q', type: 'text', defaultOperator: 'gte' }],
      [
        'defaultOperator on select',
        { id: 'r', label: 'R', type: 'select', options: ['A'], defaultOperator: 'is' },
      ],
      ['defaultOperator on date_range', { id: 'p', label: 'P', type: 'date_range', defaultOperator: 'is' }],
      [
        'defaultOperator on grain',
        { id: 'g', label: 'G', type: 'grain', default: 'day', defaultOperator: 'is' },
      ],
      ['empty object default', { id: 'q', label: 'Q', type: 'text', default: {} }],
      [
        'partial text condition missing value',
        { id: 'q', label: 'Q', type: 'text', default: { op: 'contains' } },
      ],
      [
        'partial between missing max',
        { id: 'n', label: 'N', type: 'number', default: { op: 'between', min: 10 } },
      ],
      [
        'mixed exclude and op',
        { id: 'r', label: 'R', type: 'select', options: ['A'], default: { exclude: ['A'], op: 'is' } },
      ],
      ['unary op with value', { id: 'q', label: 'Q', type: 'text', default: { op: 'is_empty', value: 'x' } }],
      [
        'text op on number filter',
        { id: 'n', label: 'N', type: 'number', default: { op: 'contains', value: '10' } },
      ],
      ['number op on text filter', { id: 'q', label: 'Q', type: 'text', default: { op: 'gte', value: 10 } }],
      [
        'between on text filter',
        { id: 'q', label: 'Q', type: 'text', default: { op: 'between', min: 1, max: 2 } },
      ],
      ['exclude on text filter', { id: 'q', label: 'Q', type: 'text', default: { exclude: ['a'] } }],
      ['exclude on number filter', { id: 'n', label: 'N', type: 'number', default: { exclude: ['1'] } }],
      [
        'condition on select filter',
        { id: 'r', label: 'R', type: 'select', options: ['A'], default: { op: 'is', value: 'A' } },
      ],
      [
        'multi-item array on single select',
        { id: 'r', label: 'R', type: 'select', options: ['A', 'B'], default: ['A', 'B'] },
      ],
      [
        'multi-item exclude on single select',
        { id: 'r', label: 'R', type: 'select', options: ['A', 'B'], default: { exclude: ['A', 'B'] } },
      ],
      [
        'inverted between bounds',
        { id: 'n', label: 'N', type: 'number', default: { op: 'between', min: 500, max: 100 } },
      ],
      [
        'empty between bounds',
        { id: 'n', label: 'N', type: 'number', default: { op: 'between', min: null, max: null } },
      ],
      [
        'non-numeric string on number filter',
        { id: 'n', label: 'N', type: 'number', default: 'not-a-number' },
      ],
      ['array on text filter', { id: 'q', label: 'Q', type: 'text', default: ['a'] }],
      ['number on date_range filter', { id: 'p', label: 'P', type: 'date_range', default: 123 }],
      ['array on grain filter', { id: 'g', label: 'G', type: 'grain', default: ['day'] }],
    ]

    for (const [label, filter] of cases) {
      const read = parseFilters([filter])
      expect('wrong' in read, label).toBe(true)
    }

    const legacyNumbers = parseFilters([
      { id: 'r', label: 'R', type: 'select', options: ['42'], default: 42 },
      { id: 'q', label: 'Q', type: 'text', default: 42 },
    ])
    expect('dashboard' in legacyNumbers).toBe(true)
  })

  test('withInferredBlockClock infers hour/day clock for relative-time SQL without overriding explicit clock', () => {
    const base = { id: 'w', title: 'W', type: 'kpi' as const }
    expect(
      withInferredBlockClock({ ...base, sql: 'select count(*) as value from t where ts >= now()' }),
    ).toMatchObject({ clock: 'hour' })
    expect(
      withInferredBlockClock({ ...base, sql: 'select count(*) as value from t where d = current_date' }),
    ).toMatchObject({ clock: 'day' })
    expect(
      withInferredBlockClock({
        ...base,
        sql: 'select count(*) as value from t where ts >= now()',
        clock: 'day',
      }),
    ).toMatchObject({ clock: 'day' })
    expect(
      withInferredBlockClock({ ...base, sql: "select count(*) as value from t where d = date 'today'" }),
    ).toMatchObject({ clock: 'day' })
    expect(
      withInferredBlockClock({
        ...base,
        sql: "select count(*) as value, 'now()' as label from t -- current_date",
      }),
    ).not.toHaveProperty('clock')
    expect(
      withInferredBlockClock({
        ...base,
        sql: 'select count(*) as value from t where ts >= now()',
        completePeriodsOnly: true,
      }),
    ).not.toHaveProperty('clock')
  })
})
