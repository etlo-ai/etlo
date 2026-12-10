import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import { inlineParams } from '../shared/query-params.ts'
import type { DashboardFilter, WidgetDef } from '../shared/types.ts'
import { compileWidgetQuery, declarationStructureProblem } from './compile/index.ts'

const TODAY = parseDay('2026-10-22')!

const filters: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
]

function widget(overrides: Partial<WidgetDef>): WidgetDef {
  return {
    id: 'revenue',
    title: 'Revenue',
    type: 'bar',
    sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1',
    x: 'bucket',
    y: 'revenue',
    series: 'split',
    ...overrides,
  }
}

describe('breakdown placeholder compilation', () => {
  test('compiles {{breakdown}} to a quoted identifier from the allowlist, including SQL keywords', () => {
    const w = widget({
      breakdowns: [{ column: 'plan' }, { column: 'order' }],
      breakdown: 'order',
    })
    const query = compileWidgetQuery(w, filters, {}, TODAY)
    expect(query.sql).toContain('as bucket, "order" as split,')
    expect(query.breakdown).toBe('order')

    const overridden = compileWidgetQuery(w, filters, {}, TODAY, { breakdown: 'plan' })
    expect(overridden.sql).toContain('as bucket, "plan" as split,')
    expect(overridden.breakdown).toBe('plan')
  })

  test('compiles {{breakdown}} to a typed NULL when no breakdown is in effect', () => {
    const w = widget({
      breakdowns: [{ column: 'plan' }, { column: 'region' }],
    })
    const defaultNone = compileWidgetQuery(w, filters, {}, TODAY)
    expect(defaultNone.sql).toContain('CAST(NULL AS VARCHAR) as split')
    expect(defaultNone.breakdown).toBeNull()

    const withDefault = widget({
      breakdowns: [{ column: 'plan' }],
      breakdown: 'plan',
    })
    const cleared = compileWidgetQuery(withDefault, filters, {}, TODAY, { breakdown: null })
    expect(cleared.sql).toContain('CAST(NULL AS VARCHAR) as split')
    expect(cleared.breakdown).toBeNull()
  })

  test('refuses a breakdown column outside the widget allowlist before producing SQL', () => {
    const w = widget({
      breakdowns: [{ column: 'plan' }, { column: 'region' }],
      breakdown: 'plan',
    })
    expect(() => compileWidgetQuery(w, filters, {}, TODAY, { breakdown: 'secret_col' })).toThrow(
      /not in breakdowns/i,
    )
    expect(() => compileWidgetQuery(w, filters, {}, TODAY, { breakdown: 'plan; drop table orders' })).toThrow(
      /not in breakdowns/i,
    )
  })

  test('keeps a dashboard filter named breakdown for plain widgets and refuses widgets declaring breakdowns', () => {
    const withBreakdownFilter: DashboardFilter[] = [
      ...filters,
      { id: 'breakdown', label: 'Breakdown', type: 'select', options: ['a', 'b'], default: 'a' },
    ]
    const plain = widget({
      sql: 'select region, sum(amount) as revenue from models.orders where category = {{breakdown}} group by 1',
      x: 'region',
      series: undefined,
    })
    const compiled = compileWidgetQuery(plain, withBreakdownFilter, {}, TODAY)
    expect(compiled.sql).toBe(
      'select region, sum(amount) as revenue from models.orders where category = $p1 group by 1',
    )
    expect(compiled.params).toEqual({ p1: 'a' })
    expect(compiled.filters).toEqual(['breakdown'])
    expect(compiled.breakdown).toBeNull()

    const conflicting = widget({
      breakdowns: [{ column: 'plan' }],
      breakdown: 'plan',
    })
    expect(declarationStructureProblem(conflicting, withBreakdownFilter)).toMatch(/rename.*filter/i)
    expect(() => compileWidgetQuery(conflicting, withBreakdownFilter, {}, TODAY)).toThrow(/rename.*filter/i)
  })

  test('composes rows as a CTE in front of sql with shared parameter numbering and merged filter refs', () => {
    const w = widget({
      rows: 'select id, created_at, amount, plan, region from models.orders where {{period: created_at}} [[and region in {{region}}]];',
      sql: 'with totals as (select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all) select * from totals order by 1;',
      breakdowns: [{ column: 'plan' }, { column: 'region' }],
      breakdown: 'plan',
    })
    const query = compileWidgetQuery(w, filters, { region: ['EMEA'] }, TODAY)
    expect(query.params).toEqual({
      p1: '2026-09-23',
      p2: '2026-10-23',
      p3: 'EMEA',
      p4: 'month',
    })
    expect(query.filters).toEqual(['grain', 'period', 'region'])
    expect(query.grain).toBe('month')
    expect(query.grainColumn).toBe('created_at')
    expect(query.breakdown).toBe('plan')
    expect(inlineParams(query.sql, query.params)).toContain("local_day_start(created_at, '2026-09-23')")
    expect(inlineParams(query.sql, query.params)).toContain("date_trunc('month', local_time(created_at))")
    expect(query.sql).not.toContain(';')
  })

  test('a query that names no comparison relation is composed without one', () => {
    const w = widget({
      rows: 'select id, created_at, amount from models.orders where {{period: created_at}}',
      sql: 'select sum(amount) as value from rows',
    })
    const query = compileWidgetQuery(w, filters, { period: 'this_month' }, TODAY)
    expect(query.params).toEqual({ p1: '2026-10-01', p2: '2026-11-01' })
    expect(query.comparison).toBeNull()
    expect(query.sql).not.toContain('previous_rows')
    expect(query.sql).not.toContain('year_ago_rows')
  })

  test('composes the comparison relation a query names, read for the comparison period to date', () => {
    const reading = (relation: string) =>
      widget({
        rows: 'select id, created_at, amount from models.orders where {{period: created_at}}',
        sql: `select (select sum(amount) from rows) as value, (select sum(amount) from ${relation}) as previous`,
      })

    const previous = compileWidgetQuery(reading('previous_rows'), filters, { period: 'this_month' }, TODAY)
    expect(previous.params).toEqual({
      p1: '2026-10-01',
      p2: '2026-11-01',
      p3: '2026-09-01',
      p4: '2026-09-23',
    })
    expect(previous.comparison).toEqual({ kind: 'previous', from: '2026-09-01', to: '2026-09-23' })
    expect(previous.filters).toEqual(['period'])
    expect(previous.sql).not.toContain('year_ago_rows AS')

    const yearAgo = compileWidgetQuery(reading('year_ago_rows'), filters, { period: 'this_month' }, TODAY)
    expect(yearAgo.params).toMatchObject({ p3: '2025-10-01', p4: '2025-10-23' })
    expect(yearAgo.comparison).toEqual({ kind: 'year_ago', from: '2025-10-01', to: '2025-10-23' })
    expect(yearAgo.sql).not.toContain('previous_rows AS')

    const schemaTable = compileWidgetQuery(reading('models.previous_rows'), filters, {}, TODAY)
    expect(schemaTable.sql).not.toContain('previous_rows AS')
  })

  test('a narrowing keeps its parameter and narrows the comparison relation as it narrows rows', () => {
    const w = widget({
      rows: 'select id, created_at, amount, region from models.orders where {{period: created_at}}',
      sql: 'select (select sum(amount) from rows) as value, (select sum(amount) from previous_rows) as previous where {{grain}} is not null',
    })
    const query = compileWidgetQuery(w, filters, { period: '2026-02-01..2026-02-28' }, TODAY, {
      breakdown: null,
      rowsWhere: '"region" = $p3',
      rowsParams: { p3: 'EMEA' },
    })
    expect(query.params).toEqual({
      p1: '2026-02-01',
      p2: '2026-03-01',
      p3: 'EMEA',
      p4: '2026-01-04',
      p5: '2026-02-01',
      p6: 'month',
    })
    expect(query.sql.split('AS _r WHERE "region" = $p3')).toHaveLength(3)
  })

  test('ignoresFilters compiles both rows and sql on filter defaults and reports no filters', () => {
    const w = widget({
      rows: 'select id, created_at, amount, plan, region from models.orders where {{period: created_at}} [[and region in {{region}}]]',
      breakdowns: [{ column: 'plan' }],
      breakdown: 'plan',
      ignoresFilters: true,
    })
    const query = compileWidgetQuery(w, filters, { period: 'last_7_days', region: ['EMEA'] }, TODAY)
    expect(query.filters).toEqual([])
    expect(query.params).toEqual({
      p1: '2026-09-23',
      p2: '2026-10-23',
      p3: 'month',
    })
    expect(query.breakdown).toBe('plan')
  })

  test('partial ignoresFilters strips ignored values, isolates auto grain to ignored period default, and excludes ignored metadata', () => {
    const autoGrainFilters = [
      ...filters.filter((f) => f.id !== 'grain'),
      { id: 'grain', label: 'Grain', type: 'grain' as const, default: 'auto', follows: 'period' },
    ]
    const w = widget({
      rows: 'select id, created_at, amount, plan, region from models.orders where {{period: created_at}} [[and region in {{region}}]]',
      sql: 'select {{grain: created_at}} as month, sum(amount) as revenue from rows group by 1',
      ignoresFilters: ['period'],
    })
    const query = compileWidgetQuery(w, autoGrainFilters, { period: 'last_7_days', region: ['EMEA'] }, TODAY)
    expect(query.filters).toEqual(['grain', 'region'])
    expect(query.grain).toBe('day')
    expect(query.grainFilter).toBe('grain')
    expect(query.params).toEqual({
      p1: '2026-09-23',
      p2: '2026-10-23',
      p3: 'EMEA',
      p4: 'day',
    })

    const longPeriodFilters = [
      { id: 'period', label: 'Period', type: 'date_range' as const, default: 'last_12_months' },
      { id: 'grain', label: 'Grain', type: 'grain' as const, default: 'auto', follows: 'period' },
      { id: 'region', label: 'Region', type: 'select' as const, multiple: true, options: ['EMEA', 'NA'] },
    ]
    const standalone = widget({
      sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.orders where {{period: created_at}} [[and region in {{region}}]] group by 1',
      ignoresFilters: ['period'],
    })
    const iso = compileWidgetQuery(
      standalone,
      longPeriodFilters,
      { period: 'last_7_days', region: ['EMEA'] },
      TODAY,
    )
    expect(iso.filters).toEqual(['grain', 'region'])
    expect(iso.grain).toBe('month')
    expect(iso.grainFilter).toBe('grain')

    const ignoringGrain = compileWidgetQuery(
      { ...standalone, ignoresFilters: ['grain'] },
      longPeriodFilters,
      { period: 'last_7_days', grain: 'year', region: ['EMEA'] },
      TODAY,
    )
    expect(ignoringGrain.filters).toEqual(['period', 'region'])
    expect(ignoringGrain.grain).toBe('day')
    expect(ignoringGrain.grainFilter).toBeNull()
  })

  test('widens bounded periods by leading lookback buckets for both standalone and composed widgets, leaving unbounded periods untouched', () => {
    const standalone = widget({
      sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.orders where {{period: created_at}} group by 1',
    })
    const daily = compileWidgetQuery(
      standalone,
      filters,
      { period: '2026-03-01..2026-03-31', grain: 'day' },
      TODAY,
      {
        breakdown: null,
        periodLookback: { buckets: 6, grain: 'day' },
      },
    )
    expect(daily.params).toEqual({ p1: 'day', p2: '2026-02-23', p3: '2026-04-01' })

    const weekly = compileWidgetQuery(
      standalone,
      filters,
      { period: '2026-07-25..2026-10-22', grain: 'week' },
      TODAY,
      {
        breakdown: null,
        periodLookback: { buckets: 3, grain: 'week' },
      },
    )
    expect(weekly.params).toEqual({ p1: '2026-06-29', p2: '2026-10-23' })

    const allTime = compileWidgetQuery(standalone, filters, { period: 'all_time', grain: 'day' }, TODAY, {
      breakdown: null,
      periodLookback: { buckets: 6, grain: 'day' },
    })
    expect(allTime.params).toEqual({ p1: 'day' })

    const composed = widget({
      rows: 'select id, created_at, amount from models.orders where {{period: created_at}}',
      sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from rows group by 1',
    })
    const composedLookback = compileWidgetQuery(
      composed,
      filters,
      { period: '2026-04-01..2026-06-30', grain: 'month' },
      TODAY,
      {
        breakdown: null,
        periodLookback: { buckets: 2, grain: 'month' },
      },
    )
    expect(composedLookback.params).toEqual({ p1: '2026-02-01', p2: '2026-07-01', p3: 'month' })
  })

  test('compiles comparison periods with optional lookback and unclipped full spans for running presets', () => {
    const standalone = widget({
      sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.orders where {{period: created_at}} group by 1',
    })
    const prevWithLookback = compileWidgetQuery(
      standalone,
      filters,
      { period: '2026-03-01..2026-03-31', grain: 'day' },
      TODAY,
      {
        breakdown: null,
        periodAs: 'previous',
        periodLookback: { buckets: 6, grain: 'day' },
      },
    )
    expect(prevWithLookback.params).toEqual({ p1: 'day', p2: '2026-01-23', p3: '2026-03-01' })

    const clippedThisMonth = compileWidgetQuery(
      standalone,
      filters,
      { period: 'this_month', grain: 'day' },
      TODAY,
      {
        breakdown: null,
        periodAs: 'previous',
      },
    )
    expect(clippedThisMonth.params).toEqual({ p1: 'day', p2: '2026-09-01', p3: '2026-09-23' })

    const unclippedThisMonth = compileWidgetQuery(
      standalone,
      filters,
      { period: 'this_month', grain: 'day' },
      TODAY,
      {
        breakdown: null,
        periodAs: 'previous',
        unclippedComparison: true,
      },
    )
    expect(unclippedThisMonth.params).toEqual({ p1: 'day', p2: '2026-09-01', p3: '2026-10-01' })

    const unclippedYtd = compileWidgetQuery(
      standalone,
      filters,
      { period: 'year_to_date', grain: 'month' },
      TODAY,
      {
        breakdown: null,
        periodAs: 'previous',
        unclippedComparison: true,
      },
    )
    expect(unclippedYtd.params).toEqual({ p1: 'month', p2: '2025-01-01', p3: '2026-01-01' })

    const twoDates: DashboardFilter[] = [
      ...filters,
      { id: 'ship_date', label: 'Ship date', type: 'date_range', default: 'all_time' },
    ]
    const withOptionalShipDate = widget({
      sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.orders where {{period: created_at}} [[and {{ship_date: shipped_at}}]] group by 1',
    })
    const scoped = compileWidgetQuery(
      withOptionalShipDate,
      twoDates,
      { period: '2026-03-01..2026-03-10', ship_date: 'all_time', grain: 'day' },
      TODAY,
      {
        breakdown: null,
        periodAs: 'previous',
        periodFilterId: 'period',
      },
    )
    expect(scoped.sql).not.toContain('FALSE')
    expect(scoped.params).toEqual({ p1: 'day', p2: '2026-02-19', p3: '2026-03-01' })
  })
})
