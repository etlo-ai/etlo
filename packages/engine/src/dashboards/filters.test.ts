import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import { inlineParams } from '../shared/query-params.ts'
import { compileFilters, filterDefinitionProblems, normalizeFilterValues } from './filters.ts'
import type { DashboardFilter } from '../shared/types.ts'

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

describe('placeholders', () => {
  test('SQL without placeholders is returned unchanged', () => {
    expect(compile('select 1')).toEqual({
      sql: 'select 1',
      params: {},
      filters: [],
      grain: null,
      grainFilter: null,
      grainColumn: null,
      comparison: null,
      breakdown: null,
      boundsByPlaceholder: new Map(),
    })
  })

  test('{{id}} binds a parameter and IN expands to a list', () => {
    const query = compile('select * from t where stage = {{stage}} and owner in {{owner}}', {
      stage: 'won',
      owner: ['Ada', 'Bo'],
    })
    expect(query.sql).toBe('select * from t where stage = $p1 and owner in ($p2, $p3)')
    expect(query.params).toEqual({ p1: 'won', p2: 'Ada', p3: 'Bo' })
    expect(query.filters).toEqual(['owner', 'stage'])
  })

  test('{{id: column}} is a condition on the column', () => {
    expect(compile('select 1 where {{owner: d.owner}}', { owner: ['Ada'] }).sql).toBe(
      'select 1 where d.owner IN ($p1)',
    )
    expect(compile('select 1 where {{stage: "Deal Stage"}}', { stage: 'won' }).sql).toBe(
      'select 1 where "Deal Stage" = $p1',
    )
    expect(compile('select 1 where amount >= {{min}}').params).toEqual({ p1: 100 })
  })

  test('a filter named like a property every object has reads its own value, not the inherited one', () => {
    const constructor: DashboardFilter = {
      id: 'constructor',
      label: 'C',
      type: 'date_range',
      default: 'last_7_days',
    }
    const sql = 'select 1 where {{constructor: d}}'
    expect(compileFilters(sql, [constructor], {}, TODAY).params).toEqual({
      p1: '2026-10-16',
      p2: '2026-10-23',
    })
    expect(normalizeFilterValues([constructor], {})).toEqual({})
  })

  test('date ranges expand against a column; all time is TRUE', () => {
    const query = compile('select 1 where {{period: closed_at}}')
    expect(query.sql).toBe(
      'select 1 where (closed_at >= local_day_start(closed_at, $p1) AND closed_at < local_day_start(closed_at, $p2))',
    )
    expect(query.params).toEqual({ p1: '2026-09-23', p2: '2026-10-23' })
    expect(compile('select 1 where {{period: closed_at}}', { period: 'all_time' }).sql).toBe(
      'select 1 where TRUE',
    )
    expect(compile('select 1 where {{period: closed_at}}', { period: '2026-01-01..' }).sql).toBe(
      'select 1 where (closed_at >= local_day_start(closed_at, $p1))',
    )
  })

  test('{{grain: column}} truncates to the bound grain; bare {{grain}} binds the value alone', () => {
    const query = compile('select {{grain: created_at}} as bucket, count(*) as n from t group by 1')
    expect(query.sql).toBe(
      'select local_week_start(local_time(created_at)) as bucket, count(*) as n from t group by 1',
    )
    expect(query.params).toEqual({})
    expect(query.filters).toEqual(['grain'])
    expect(query.grain).toBe('week')
    expect(query.grainFilter).toBe('grain')
    expect(query.grainColumn).toBe('created_at')

    const monthly = compile('select {{grain: created_at}} as bucket, count(*) as n from t group by 1', {
      grain: 'month',
    })
    expect(monthly.sql).toBe(
      'select date_trunc($p1, local_time(created_at)) as bucket, count(*) as n from t group by 1',
    )
    expect(monthly.params).toEqual({ p1: 'month' })

    const bare = compile('select {{grain}} as grain', { grain: 'month' })
    expect(bare.sql).toBe('select $p1 as grain')
    expect(bare.params).toEqual({ p1: 'month' })
    expect(bare.grain).toBe('month')
    expect(bare.grainFilter).toBe('grain')
    expect(bare.grainColumn).toBeNull()

    const unbucketed = compile('select 1 where {{period: closed_at}}')
    expect(unbucketed.grain).toBeNull()
    expect(unbucketed.grainFilter).toBeNull()
    expect(unbucketed.grainColumn).toBeNull()
  })

  test('an auto grain binds the grain the period resolves to and follows the date filter', () => {
    const sql = 'select {{grain: created_at}} as bucket, count(*) as n from t group by 1'
    const daily = compile(sql, { grain: 'auto' })
    expect(daily.sql).toBe(
      'select date_trunc($p1, local_time(created_at)) as bucket, count(*) as n from t group by 1',
    )
    expect(daily.params).toEqual({ p1: 'day' })
    expect(daily.grain).toBe('day')
    expect(daily.filters).toEqual(['grain', 'period'])
    expect(compile(sql, { grain: 'auto', period: 'last_12_months' }).grain).toBe('month')
    expect(compile(sql, { grain: 'auto', period: 'all_time' }).grain).toBe('year')
    expect(compile(sql, { grain: 'auto', period: null }).grain).toBe('year')
    expect(compile('select {{grain}} as grain', { grain: 'auto' }).params).toEqual({ p1: 'day' })
  })

  test('with several date filters an auto grain follows the one it names', () => {
    const sql = 'select {{grain: created_at}} as bucket from t'
    const several: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_7_days' },
      { id: 'compare', label: 'Compare with', type: 'date_range', default: 'last_year' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'compare' },
    ]
    const query = compileFilters(sql, several, {}, TODAY)
    expect(query.grain).toBe('month')
    expect(query.filters).toEqual(['compare', 'grain'])
    expect(compileFilters(sql, several, { compare: 'last_week' }, TODAY).grain).toBe('day')
  })

  test('an auto grain on a dashboard without a date filter shows all time, so it is yearly', () => {
    const alone: DashboardFilter[] = [{ id: 'grain', label: 'Grain', type: 'grain', default: 'auto' }]
    const query = compileFilters('select {{grain: created_at}} as bucket from t', alone, {}, TODAY)
    expect(query.grain).toBe('year')
    expect(query.filters).toEqual(['grain'])
  })

  test('optional blocks are dropped when a filter inside is empty', () => {
    const sql = 'select * from t where true [[and owner in {{owner}}]] [[and name ilike {{q}}]]'
    expect(compile(sql).sql).toBe('select * from t where true  ')
    expect(compile(sql, { owner: ['Ada'], q: '%a%' }).sql).toBe(
      'select * from t where true and owner in ($p1) and name ilike $p2',
    )
    expect(compile('select 1 [[where amount > {{min}}]]', { min: null }).sql).toBe('select 1 ')
    expect(compile('select 1 [[where {{period: at}}]]', { period: 'all_time' }).sql).toBe('select 1 ')
  })

  test('a value that is no period is read only by an optional block that is kept, wherever it stands in it', () => {
    const blocks = [
      'select 1 [[where {{period: at}} and owner in {{owner}}]]',
      'select 1 [[where owner in {{owner}} and {{period: at}}]]',
    ]
    for (const sql of blocks) {
      expect(compile(sql, { period: 'last_365_days' }).sql).toBe('select 1 ')
      expect(() => compile(sql, { period: 'last_365_days', owner: ['Ada'] })).toThrow(
        `Filter "period": "last_365_days" isn't a date preset`,
      )
    }
  })

  test('a filter in a dropped optional block is still referenced, so the widget runs again when it gets a value', () => {
    const dropped = compile('select * from t where true [[and owner in {{owner}}]]')
    expect(dropped.sql).toBe('select * from t where true ')
    expect(dropped.filters).toEqual(['owner'])
  })

  test('outside optional blocks, an empty value falls back to the default or is an error', () => {
    expect(compile('select 1 where amount > {{min}}', { min: null }).params).toEqual({ p1: 100 })
    expect(() => compile('select 1 where name = {{q}}')).toThrow('has no value and no default')
  })

  test('unknown filters, bad columns and malformed blocks are clear errors', () => {
    expect(() => compile('select 1 where x = {{region}}')).toThrow(
      `Unknown filter "region" in {{region}}. This dashboard's filters are: period, owner`,
    )
    expect(() => compileFilters('select {{x}}', [], {}, TODAY)).toThrow(
      "Add it to the dashboard's filters first",
    )
    expect(() => compile('select 1 where {{period}}')).toThrow('needs a column: {{period: created_at}}')
    expect(() => compile('select 1 where owner = {{owner}}', { owner: ['Ada'] })).toThrow(
      'write IN {{owner}}',
    )
    expect(() => compile('select 1 [[and x = 1]]')).toThrow('must contain a {{filter}}')
    expect(() => compile('select 1 [[and [[{{q}}]] ]]')).toThrow('cannot be nested')
    expect(() => compile('select 1 [[and {{q}}')).toThrow('never closed')
    expect(() => compile('select 1 ]]')).toThrow('without a matching [[')
  })
})

describe('inlining for the SQL editor', () => {
  test('strings are single-quoted with embedded quotes doubled; numbers are written as is', () => {
    expect(inlineParams('where name = $p1 and amount >= $p2', { p1: "O'Brien", p2: 100 })).toBe(
      "where name = 'O''Brien' and amount >= 100",
    )
  })

  test('$p10 is not read as $p1 followed by a 0', () => {
    const params = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i + 1}`, `v${i + 1}`]))
    expect(inlineParams('in ($p1, $p10, $p2)', params)).toBe("in ('v1', 'v10', 'v2')")
  })

  test('an IN list and a date range compile to literals a person can run', () => {
    const query = compile(
      'select 1 from t where owner in {{owner}} and {{period: closed_at}} and amount >= {{min}}',
      { owner: ['Ada', 'Bo'], period: 'last_7_days' },
    )
    expect(inlineParams(query.sql, query.params)).toBe(
      "select 1 from t where owner in ('Ada', 'Bo') and (closed_at >= local_day_start(closed_at, '2026-10-16') AND closed_at < local_day_start(closed_at, '2026-10-23')) and amount >= 100",
    )
  })

  test('a $p1 the author wrote inside a string literal is left alone', () => {
    expect(
      inlineParams("where note like '%$p1%' and a = $p1 and b = 'it''s $p2' and c = $p2", { p1: 'x', p2: 2 }),
    ).toBe("where note like '%$p1%' and a = 'x' and b = 'it''s $p2' and c = 2")
  })

  test('booleans inline to SQL literals and a parameter without a value or of another type is refused', () => {
    expect(inlineParams('where a = $p1 and b = $p2', { p1: true, p2: false })).toBe(
      'where a = TRUE and b = FALSE',
    )
    expect(() => inlineParams('where a = $p1', {})).toThrow('Parameter $p1 has no value')
    expect(() => inlineParams('where a = $p1', { p1: {} as unknown as string })).toThrow(
      'Cannot write a object',
    )
  })
})

describe('injection', () => {
  test('values are always bound, never spliced into SQL', () => {
    const evil = "x'); drop table models.deals; --"
    const query = compile('select * from t where stage = {{stage}} [[and name = {{q}}]]', {
      stage: evil,
      q: '{{owner}} ]] [[',
    })
    expect(query.sql).toBe('select * from t where stage = $p1 and name = $p2')
    expect(query.params).toEqual({ p1: evil, p2: '{{owner}} ]] [[' })
  })

  test('only identifiers are accepted as columns', () => {
    for (const column of [
      'closed_at) or (1=1',
      'closed_at; drop table x',
      'closed_at -- comment',
      '"a"" or 1=1 --"',
      "'closed_at'",
      'f(x)',
      'a.b.c.d.e',
      '',
    ]) {
      expect(() => compile(`select 1 where {{period: ${column}}}`)).toThrow()
      expect(() => compile(`select {{grain: ${column}}} from t`)).toThrow()
    }
  })

  test('a grain is bound, never written into the truncation', () => {
    expect(() => normalizeFilterValues(filters, { grain: "week') or (1=1" })).toThrow(
      `Filter "grain": "week') or (1=1" isn't a grain (day, week, month, quarter, year, auto)`,
    )
    expect(() => compile('select {{grain: at}} from t', { grain: 'hour' })).toThrow(`"hour" isn't a grain`)
    const query = compile('select {{grain: at}} from t', { grain: 'quarter' })
    expect(query.sql).not.toContain('quarter')
    expect(query.params).toEqual({ p1: 'quarter' })
  })

  test('values are checked against the filter type', () => {
    expect(() => normalizeFilterValues(filters, { min: '1; drop table x' })).toThrow(
      'Filter "min": "1; drop table x" is not a number',
    )
    expect(() => normalizeFilterValues(filters, { period: "last_30_days' or 1=1" })).toThrow(
      "isn't a date preset",
    )
    expect(() => normalizeFilterValues(filters, { stage: ['open', 'won'] })).toThrow('only one value allowed')
    expect(() => normalizeFilterValues(filters, { q: { toString: 'x' } })).toThrow('expected text')
    expect(normalizeFilterValues(filters, { min: '42', owner: 'Ada', unknown: 1, q: '' })).toEqual({
      min: 42,
      owner: ['Ada'],
      q: null,
    })
  })
})

describe('comparison periods', () => {
  const previous = (value: string) =>
    compile('select 1 where {{period.previous: closed_at}}', { period: value })
  const yearAgo = (value: string) =>
    compile('select 1 where {{period.year_ago: closed_at}}', { period: value })
  const dates = (query: { params: Record<string, string | number | boolean> }) => [
    query.params.p1,
    query.params.p2,
  ]

  test('previous is the span of equal length before a rolling or fixed period', () => {
    const query = previous('last_30_days')
    expect(query.sql).toBe(
      'select 1 where (closed_at >= local_day_start(closed_at, $p1) AND closed_at < local_day_start(closed_at, $p2))',
    )
    expect(dates(query)).toEqual(['2026-08-24', '2026-09-23'])
    expect(query.filters).toEqual(['period'])
    expect(query.comparison).toEqual({ kind: 'previous', from: '2026-08-24', to: '2026-09-23' })
    expect(dates(previous('2026-01-01..2026-03-31'))).toEqual(['2025-10-03', '2026-01-01'])
  })

  test('all time and open-ended ranges have no comparison period, so both compile to FALSE', () => {
    for (const value of ['all_time', '2026-01-01..', '..2026-03-31']) {
      expect(previous(value).sql).toBe('select 1 where FALSE')
      expect(yearAgo(value).sql).toBe('select 1 where FALSE')
      expect(previous(value).comparison).toEqual({ kind: 'previous', from: null, to: null })
    }
    expect(
      compile('select 1 where {{period: at}} and {{period.previous: at}}', { period: 'all_time' }).sql,
    ).toBe('select 1 where TRUE and FALSE')
  })

  test('the KPI shape binds the period and its comparison as parameters', () => {
    const query = compile(
      'select sum(amount) filter (where {{period: closed_at}}) as value, sum(amount) filter (where {{period.previous: closed_at}}) as previous from models.deals',
    )
    expect(query.sql).toBe(
      'select sum(amount) filter (where (closed_at >= local_day_start(closed_at, $p1) AND closed_at < local_day_start(closed_at, $p2))) as value, sum(amount) filter (where (closed_at >= local_day_start(closed_at, $p3) AND closed_at < local_day_start(closed_at, $p4))) as previous from models.deals',
    )
    expect(query.params).toEqual({ p1: '2026-09-23', p2: '2026-10-23', p3: '2026-08-24', p4: '2026-09-23' })
    expect(query.comparison).toEqual({ kind: 'previous', from: '2026-08-24', to: '2026-09-23' })
    expect(compile('select 1 where {{period: at}}').comparison).toBeNull()
  })

  test('an unknown kind, a filter that is not a date range, or no column is an error', () => {
    expect(() => compile('select 1 where {{period.last_year: at}}')).toThrow(
      'Unknown comparison "last_year" in {{period.last_year: at}}: use {{period.previous: at}} or {{period.year_ago: at}}',
    )
    expect(() => compile('select 1 where {{owner.previous: o}}', { owner: ['Ada'] })).toThrow(
      'Filter "owner" is a select filter; only date_range filters have comparison periods',
    )
    expect(() => compile('select 1 where {{period.previous}}')).toThrow('needs a column')
  })
})

describe('filter definitions', () => {
  test('reports problems for the agent', () => {
    expect(filterDefinitionProblems(filters)).toEqual([])
    expect(
      filterDefinitionProblems([
        { id: 'Period', label: 'P', type: 'date_range' },
        { id: 'a', label: '', type: 'select' },
        { id: 'b', label: 'B', type: 'color' },
        { id: 'c', label: 'C', type: 'text', options: ['x'] },
        { id: 'd', label: 'D', type: 'date_range', default: 'last_fortnight' },
        { id: 'd', label: 'D2', type: 'number' },
        { id: 'e', label: 'E', type: 'grain', default: 'hour', follows: 'd' },
        { id: 'f', label: 'F', type: 'grain', follows: 'd' },
      ]),
    ).toEqual([
      'Filter "Period": id must be lowercase snake_case',
      'Filter "a": needs a label',
      'Filter "a": options must be a SELECT (first column = value) or a list of values',
      'Filter "b": type must be one of date_range, select, text, number, grain',
      'Filter "c": multiple and options only apply to select filters',
      expect.stringContaining('Filter "d": "last_fortnight" isn\'t a date preset') as unknown as string,
      'Filter "d": duplicate id',
      'Filter "e": "hour" isn\'t a grain (day, week, month, quarter, year, auto) (default)',
      'Filter "f": needs a default grain: day, week, month, quarter, year or auto',
    ])
  })

  test('a grain among several date filters must say which one it follows', () => {
    const period: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range' }
    const compare: DashboardFilter = { id: 'compare', label: 'Compare', type: 'date_range' }
    const owner: DashboardFilter = { id: 'owner', label: 'Owner', type: 'select', options: ['Ada'] }
    const grain = (follows?: string): DashboardFilter => ({
      id: 'grain',
      label: 'Grain',
      type: 'grain',
      default: 'auto',
      follows,
    })
    expect(filterDefinitionProblems([period, compare, grain()])).toEqual([
      'Filter "grain": with several date_range filters (period, compare), follows must name the one the auto grain resolves from',
    ])
    expect(filterDefinitionProblems([period, compare, grain('compare')])).toEqual([])
    expect(filterDefinitionProblems([period, owner, grain('owner')])).toEqual([
      'Filter "grain": follows must name a date_range filter; "owner" is a select filter',
    ])
    expect(filterDefinitionProblems([period, grain('compare')])).toEqual([
      'Filter "grain": follows must name a date_range filter of this dashboard; there is no filter "compare"',
    ])
    expect(filterDefinitionProblems([period, grain()])).toEqual([])
    expect(filterDefinitionProblems([grain()])).toEqual([])
    expect(filterDefinitionProblems([{ ...period, follows: 'period' }])).toEqual([
      'Filter "period": follows only applies to grain filters',
    ])
  })
})
