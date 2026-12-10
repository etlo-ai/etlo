import { describe, expect, test } from 'bun:test'
import type { ColumnKind, QueryResult, WidgetDef } from '../shared/types.ts'
import { completePeriodsProblem, drawableTypes, widgetProblem } from './widget-validation.ts'

const typed = (columns: [string, ColumnKind][], rows: Record<string, unknown>[] = []): QueryResult => ({
  columns: columns.map(([name, kind]) => ({
    name,
    type: kind === 'number' ? 'DOUBLE' : kind === 'date' ? 'DATE' : 'VARCHAR',
    kind,
  })),
  rows,
})

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'scatter',
  sql: '',
  ...overrides,
})

test('completePeriodsOnly needs a grain placeholder, named in the message', () => {
  expect(completePeriodsProblem(widget({ completePeriodsOnly: true }), null)).toBe(
    'completePeriodsOnly needs {{grain: column}} in the SQL, so the engine knows which bucket is still open',
  )
  expect(completePeriodsProblem(widget({ completePeriodsOnly: true }), 'month')).toBeNull()
  expect(completePeriodsProblem(widget({}), null)).toBeNull()
})

test('a widget that declares breakdowns and has none in effect offers the types that draw without a series', () => {
  const split = typed(
    [
      ['month', 'date'],
      ['split', 'string'],
      ['revenue', 'number'],
    ],
    [{ month: '2026-01-01', split: null, revenue: 10 }],
  )
  const declared = widget({
    type: 'bar',
    x: 'month',
    y: 'revenue',
    series: 'split',
    breakdowns: [{ column: 'plan' }],
  })
  expect(drawableTypes(declared, split, null)).toEqual([
    'bar',
    'line',
    'area',
    'pie',
    'table',
    'funnel',
    'waterfall',
  ])
  expect(drawableTypes(declared, split, 'plan')).toEqual(['bar', 'line', 'area', 'table', 'pivot', 'cohort'])
})

describe('scatter validation', () => {
  const deals = typed(
    [
      ['cycle_days', 'number'],
      ['amount', 'number'],
      ['seats', 'number'],
      ['company', 'string'],
      ['segment', 'string'],
    ],
    [{ cycle_days: 14, amount: 40_000, seats: 25, company: 'Acme', segment: 'Enterprise' }],
  )

  test('accepts numeric x and single numeric y with optional series, numeric size and label', () => {
    expect(
      widgetProblem(
        widget({
          type: 'scatter',
          x: 'cycle_days',
          y: 'amount',
          series: 'segment',
          size: 'seats',
          label: 'company',
          labels: true,
          referenceLines: [{ value: 50_000, label: 'Target' }],
          yAxis: { min: 0, max: 100_000 },
        }),
        deals,
      ),
    ).toBeNull()
  })

  test('requires numeric x and a single numeric y', () => {
    expect(widgetProblem(widget({ type: 'scatter', y: 'amount' }), deals)).toBe(
      'Scatter charts need x (horizontal value) and a single y (vertical value)',
    )
    expect(widgetProblem(widget({ type: 'scatter', x: 'cycle_days' }), deals)).toBe(
      'Scatter charts need x (horizontal value) and a single y (vertical value)',
    )
    expect(widgetProblem(widget({ type: 'scatter', x: 'cycle_days', y: ['amount', 'seats'] }), deals)).toBe(
      'Scatter charts need x (horizontal value) and a single y (vertical value)',
    )
    expect(widgetProblem(widget({ type: 'scatter', x: 'company', y: 'amount' }), deals)).toBe(
      'Scatter charts need a numeric x column; "company" is a string',
    )
    expect(widgetProblem(widget({ type: 'scatter', x: 'cycle_days', y: 'company' }), deals)).toBe(
      'Scatter charts need a numeric y column; "company" is a string',
    )
  })

  test('enforces the series cap on scatter charts', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({
      cycle_days: i + 1,
      amount: (i + 1) * 1000,
      segment: `s${i}`,
    }))
    const rows = typed(
      [
        ['cycle_days', 'number'],
        ['amount', 'number'],
        ['segment', 'string'],
      ],
      many,
    )
    expect(
      widgetProblem(widget({ type: 'scatter', x: 'cycle_days', y: 'amount', series: 'segment' }), rows),
    ).toContain('series "segment" has 13 values')
  })

  test('checks size and label exist in result columns, type applicability, and numeric size', () => {
    expect(
      widgetProblem(widget({ type: 'scatter', x: 'cycle_days', y: 'amount', size: 'missing' }), deals),
    ).toBe('Column "missing" is not in the result (got: cycle_days, amount, seats, company, segment)')
    expect(
      widgetProblem(widget({ type: 'scatter', x: 'cycle_days', y: 'amount', label: 'missing' }), deals),
    ).toBe('Column "missing" is not in the result (got: cycle_days, amount, seats, company, segment)')
    expect(
      widgetProblem(widget({ type: 'scatter', x: 'cycle_days', y: 'amount', size: 'company' }), deals),
    ).toBe('size needs a numeric column; "company" is a string')
    expect(widgetProblem(widget({ type: 'bar', x: 'company', y: 'amount', size: 'seats' }), deals)).toBe(
      'size only applies to scatter charts and cohorts',
    )
    expect(widgetProblem(widget({ type: 'bar', x: 'company', y: 'amount', label: 'company' }), deals)).toBe(
      'label only applies to scatter charts',
    )
  })

  test('only y prints as the widget does: x and size keep a unit beside a currency y', () => {
    const priced = { type: 'scatter' as const, x: 'cycle_days', y: 'amount', size: 'seats' }
    expect(
      widgetProblem(
        widget({
          ...priced,
          format: 'currency',
          columns: { cycle_days: { unit: 'days' }, seats: { unit: 'seats' } },
        }),
        deals,
      ),
    ).toBeNull()
    expect(
      widgetProblem(
        widget({ ...priced, unit: 'deals', columns: { cycle_days: { format: 'currency' } } }),
        deals,
      ),
    ).toBeNull()
    expect(
      widgetProblem(widget({ ...priced, format: 'currency', columns: { amount: { unit: 'deals' } } }), deals),
    ).toBe('columns.amount.unit only goes with plain numbers; a currency already says what it counts')
  })
})

describe('cohort validation', () => {
  const retention = typed(
    [
      ['cohort_month', 'date'],
      ['period', 'number'],
      ['cohort_size', 'number'],
      ['retained_pct', 'number'],
      ['plan', 'string'],
    ],
    [{ cohort_month: '2026-01-01', period: 0, cohort_size: 120, retained_pct: 1, plan: 'pro' }],
  )

  test('accepts x, series up to 24 periods, single numeric y, optional numeric size, heat and totals', () => {
    const twentyFour = Array.from({ length: 24 }, (_, period) => ({
      cohort_month: '2026-01-01',
      period,
      cohort_size: 120,
      retained_pct: 1 - period * 0.02,
      plan: 'pro',
    }))
    expect(
      widgetProblem(
        widget({
          type: 'cohort',
          x: 'cohort_month',
          series: 'period',
          y: 'retained_pct',
          size: 'cohort_size',
          heat: false,
          totals: false,
        }),
        { ...retention, rows: twentyFour },
      ),
    ).toBeNull()
  })

  test('requires x, series and a single numeric y', () => {
    expect(widgetProblem(widget({ type: 'cohort', series: 'period', y: 'retained_pct' }), retention)).toBe(
      'Cohorts need x (the cohort row), series (the period offset) and a single y (the cell value)',
    )
    expect(widgetProblem(widget({ type: 'cohort', x: 'cohort_month', y: 'retained_pct' }), retention)).toBe(
      'Cohorts need x (the cohort row), series (the period offset) and a single y (the cell value)',
    )
    expect(
      widgetProblem(
        widget({ type: 'cohort', x: 'cohort_month', series: 'period', y: ['retained_pct', 'cohort_size'] }),
        retention,
      ),
    ).toBe('Cohorts need x (the cohort row), series (the period offset) and a single y (the cell value)')
    expect(
      widgetProblem(widget({ type: 'cohort', x: 'cohort_month', series: 'period', y: 'plan' }), retention),
    ).toBe('Cohorts need a numeric y column; "plan" is a string')
  })

  test('enforces the 24-period cap on cohort series', () => {
    const twentyFive = Array.from({ length: 25 }, (_, period) => ({
      cohort_month: '2026-01-01',
      period,
      retained_pct: 0.5,
    }))
    const rows = typed(
      [
        ['cohort_month', 'date'],
        ['period', 'number'],
        ['retained_pct', 'number'],
      ],
      twentyFive,
    )
    expect(
      widgetProblem(widget({ type: 'cohort', x: 'cohort_month', series: 'period', y: 'retained_pct' }), rows),
    ).toBe('series "period" has 25 periods; keep it to 24 or fewer (filter the period offset in SQL)')
  })

  test('validates size, label, heat and totals on cohorts', () => {
    const base = { type: 'cohort' as const, x: 'cohort_month', series: 'period', y: 'retained_pct' }
    expect(widgetProblem(widget({ ...base, size: 'plan' }), retention)).toBe(
      'size needs a numeric column; "plan" is a string',
    )
    expect(widgetProblem(widget({ ...base, label: 'plan' }), retention)).toBe(
      'label only applies to scatter charts',
    )
    expect(widgetProblem(widget({ ...base, stacked: true }), retention)).toBe(
      'stacked only applies to bar and area charts',
    )
    expect(widgetProblem(widget({ type: 'bar', x: 'plan', y: 'retained_pct', heat: true }), retention)).toBe(
      'heat only applies to pivots and cohorts',
    )
    expect(
      widgetProblem(widget({ type: 'bar', x: 'plan', y: 'retained_pct', totals: true }), retention),
    ).toBe('totals only applies to tables, pivots and cohorts')
  })

  test('a cohort size keeps a unit beside percent cells', () => {
    expect(
      widgetProblem(
        widget({
          type: 'cohort',
          x: 'cohort_month',
          series: 'period',
          y: 'retained_pct',
          size: 'cohort_size',
          format: 'percent',
          columns: { cohort_size: { unit: 'users' } },
        }),
        retention,
      ),
    ).toBeNull()
  })
})

describe('drawableTypes for scatter and cohort', () => {
  test('offers scatter only when x and single y are numeric', () => {
    const numericPair = typed(
      [
        ['cycle_days', 'number'],
        ['amount', 'number'],
        ['seats', 'number'],
        ['company', 'string'],
      ],
      [{ cycle_days: 10, amount: 5000, seats: 5, company: 'Acme' }],
    )
    expect(drawableTypes(widget({ type: 'bar', x: 'cycle_days', y: 'amount' }), numericPair, null)).toContain(
      'scatter',
    )
    expect(
      drawableTypes(widget({ type: 'bar', x: 'company', y: 'amount' }), numericPair, null),
    ).not.toContain('scatter')
    expect(
      drawableTypes(widget({ type: 'bar', x: 'cycle_days', y: ['amount', 'seats'] }), numericPair, null),
    ).not.toContain('scatter')
    expect(
      drawableTypes(widget({ type: 'bar', x: 'missing', y: 'amount' }), numericPair, null),
    ).not.toContain('scatter')
  })

  test('offers cohort when x, series (<= 24), and single numeric y are present', () => {
    const periods = (count: number) =>
      typed(
        [
          ['cohort_month', 'date'],
          ['period', 'number'],
          ['retained_pct', 'number'],
          ['label', 'string'],
        ],
        Array.from({ length: count }, (_, period) => ({
          cohort_month: '2026-01-01',
          period,
          retained_pct: 0.5,
          label: 'x',
        })),
      )
    const base = { type: 'pivot' as const, x: 'cohort_month', series: 'period', y: 'retained_pct' }
    expect(drawableTypes(widget(base), periods(6), null)).toEqual([
      'bar',
      'line',
      'area',
      'table',
      'pivot',
      'cohort',
    ])
    expect(drawableTypes(widget(base), periods(18), null)).toEqual(['table', 'cohort'])
    expect(drawableTypes(widget(base), periods(25), null)).toEqual(['table'])
    expect(drawableTypes(widget({ ...base, y: 'label' }), periods(6), null)).not.toContain('cohort')
    expect(
      drawableTypes(widget({ type: 'kpi' }), typed([['value', 'number']], [{ value: 1 }]), null),
    ).toEqual(['kpi'])
  })
})

describe('table validation', () => {
  const deals = () =>
    typed([
      ['deal', 'string'],
      ['owner', 'string'],
      ['amount', 'number'],
      ['days_idle', 'number'],
    ])

  test('a table shows the columns it lists, in that order, and only names columns the query returns', () => {
    expect(widgetProblem(widget({ type: 'table', visible: ['amount', 'deal'] }), deals())).toBeNull()
    expect(widgetProblem(widget({ type: 'table', visible: ['deal', 'stage'] }), deals())).toBe(
      'visible names "stage", which is not in the result (got: deal, owner, amount, days_idle)',
    )
    expect(widgetProblem(widget({ type: 'table', visible: ['deal', 'deal'] }), deals())).toBe(
      'visible lists "deal" twice; name each column once',
    )
    expect(widgetProblem(widget({ type: 'table', visible: [] }), deals())).toBe(
      'visible is empty; list at least one column, or leave visible out to show them all',
    )
    expect(widgetProblem(widget({ type: 'bar', x: 'deal', y: 'amount', visible: ['deal'] }), deals())).toBe(
      'visible only applies to tables',
    )
  })

  test('a table can start sorted by a column it returns', () => {
    expect(
      widgetProblem(widget({ type: 'table', sort: { column: 'amount', direction: 'desc' } }), deals()),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'table', sort: { column: 'size', direction: 'desc' } }), deals()),
    ).toBe('sort.column "size" is not in the result (got: deal, owner, amount, days_idle)')
    expect(
      widgetProblem(
        widget({ type: 'table', sort: { column: 'amount', direction: 'down' as 'desc' } }),
        deals(),
      ),
    ).toBe('sort.direction "down" must be asc or desc')
    expect(
      widgetProblem(widget({ type: 'pivot', sort: { column: 'amount', direction: 'asc' } }), deals()),
    ).toBe('sort only applies to tables')
  })

  test('a table pages its rows when it has a page size from 1 to 500', () => {
    expect(widgetProblem(widget({ type: 'table', pageSize: 10 }), deals())).toBeNull()
    expect(widgetProblem(widget({ type: 'table', pageSize: 0 }), deals())).toBe(
      'pageSize 0 must be a whole number from 1 to 500: the rows on one page',
    )
    expect(widgetProblem(widget({ type: 'kpi', pageSize: 10 }), typed([['value', 'number']]))).toBe(
      'pageSize only applies to tables',
    )
  })

  test('rules color a numeric table column by its value, each with a tone and a bound', () => {
    const rules = (r: unknown) => widget({ type: 'table', columns: { amount: { rules: r as [] } } })
    expect(
      widgetProblem(
        rules([
          { below: 0, tone: 'bad' },
          { above: 50_000, tone: 'good' },
        ]),
        deals(),
      ),
    ).toBeNull()
    expect(widgetProblem(rules([{ below: 0, tone: 'red' }]), deals())).toBe(
      'columns.amount.rules[0].tone "red" must be good, bad or warning',
    )
    expect(widgetProblem(rules([{ tone: 'bad' }]), deals())).toBe(
      'columns.amount.rules[0] needs below, above or both: the values it colors',
    )
    expect(
      widgetProblem(
        widget({ type: 'table', columns: { owner: { rules: [{ below: 0, tone: 'bad' }] } } }),
        deals(),
      ),
    ).toBe('columns.owner.rules needs a numeric column; "owner" is a string')
    expect(widgetProblem(rules([{ above: 100, below: 50, tone: 'warning' }]), deals())).toBe(
      "columns.amount.rules[0] colors nothing: a value can't be above 100 and below 50; put the lower bound in above",
    )
    expect(widgetProblem(rules([{ above: 50, below: 100, tone: 'warning' }]), deals())).toBeNull()
    expect(
      widgetProblem(
        widget({ type: 'table', columns: { size: { rules: [{ below: 0, tone: 'bad' }] } } }),
        deals(),
      ),
    ).toBe(
      'columns.size.rules names a column that is not in the result (got: deal, owner, amount, days_idle)',
    )
    expect(
      widgetProblem(
        widget({
          type: 'bar',
          x: 'deal',
          y: 'amount',
          columns: { amount: { rules: [{ below: 0, tone: 'bad' }] } },
        }),
        deals(),
      ),
    ).toBe('columns.amount.rules only applies to tables')
  })

  test('sparkline style works on any result column of a table; heat and bar still require numeric columns', () => {
    const withTrend = typed([
      ['deal', 'string'],
      ['amount', 'number'],
      ['trend', 'other'],
      ['series_csv', 'string'],
    ])
    expect(
      widgetProblem(widget({ type: 'table', columns: { trend: { style: 'sparkline' } } }), withTrend),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'table', columns: { series_csv: { style: 'sparkline' } } }), withTrend),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'table', columns: { amount: { style: 'sparkline' } } }), withTrend),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'table', columns: { missing: { style: 'sparkline' } } }), withTrend),
    ).toBe(
      'columns.missing.style names a column that is not in the result (got: deal, amount, trend, series_csv)',
    )
    expect(widgetProblem(widget({ type: 'table', columns: { trend: { style: 'heat' } } }), withTrend)).toBe(
      'columns.trend.style needs a numeric column; "trend" is a other',
    )
    expect(
      widgetProblem(widget({ type: 'table', columns: { amount: { style: 'glow' as 'bar' } } }), withTrend),
    ).toBe('columns.amount.style "glow" must be heat, bar or sparkline')
    expect(
      widgetProblem(
        widget({ type: 'bar', x: 'deal', y: 'amount', columns: { trend: { style: 'sparkline' } } }),
        withTrend,
      ),
    ).toBe('columns.trend.style only applies to tables')
  })

  test('columns.<c>.total validates table numeric column aggregates', () => {
    for (const total of ['sum', 'avg', 'min', 'max', 'count', 'none'] as const) {
      expect(
        widgetProblem(widget({ type: 'table', totals: true, columns: { amount: { total } } }), deals()),
      ).toBeNull()
    }
    expect(
      widgetProblem(widget({ type: 'table', columns: { amount: { total: 'median' as 'avg' } } }), deals()),
    ).toBe('columns.amount.total "median" must be sum, avg, min, max, count or none')
    expect(widgetProblem(widget({ type: 'table', columns: { owner: { total: 'count' } } }), deals())).toBe(
      'columns.owner.total needs a numeric column; "owner" is a string',
    )
    expect(widgetProblem(widget({ type: 'table', columns: { missing: { total: 'sum' } } }), deals())).toBe(
      'columns.missing.total names a column that is not in the result (got: deal, owner, amount, days_idle)',
    )
    expect(
      widgetProblem(
        widget({ type: 'bar', x: 'deal', y: 'amount', columns: { amount: { total: 'avg' } } }),
        deals(),
      ),
    ).toBe('columns.amount.total only applies to tables')
  })
})
