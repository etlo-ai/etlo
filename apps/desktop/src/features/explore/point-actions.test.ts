import { describe, expect, test } from 'bun:test'
import { parseDay, type Day } from '@etlo/calendar'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import {
  pointCopyText,
  pointOffer,
  pointsWithRows,
  pointTitle,
  type PointContext,
} from '~/features/explore/point-actions'
import type { DashboardFilter, ExploreComparisonData, ExploreData, WidgetDef } from '~/lib/engine'

const day = (value: string): Day => parseDay(value)!

const anchor = { x: 0, y: 0 }

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'last_12_months' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
]

const NOTHING: ExploreData['narrowable'] = {
  x: null,
  series: null,
  kpi: null,
  rowsBehind: false,
  comparisonRows: null,
}

function widget(type: WidgetDef['type'], rest: Partial<WidgetDef> = {}): WidgetDef {
  return { id: 'w', title: 'Revenue', type, sql: 'select 1', ...rest }
}

function context(type: WidgetDef['type'], rest: Partial<PointContext> = {}): PointContext {
  return {
    widget: widget(type),
    rowsBehind: false,
    comparisonRows: false,
    seriesColumn: undefined,
    series: [],
    narrowable: NOTHING,
    otherGrouped: false,
    resolvedX: 'bucket',
    breakdown: null,
    filters: FILTERS,
    read: ['period', 'grain'],
    options: undefined,
    grain: null,
    grainFilter: null,
    calculation: null,
    comparisonData: null,
    ...rest,
  }
}

const BROKEN_DOWN: Partial<PointContext> = {
  widget: widget('bar', { x: 'bucket', y: 'revenue', series: 'split' }),
  rowsBehind: true,
  seriesColumn: 'split',
  series: [
    { value: 'pro', label: 'Pro' },
    { value: 'starter', label: 'starter' },
  ],
  narrowable: {
    x: { kind: 'bucket', column: 'created_at' },
    series: { kind: 'breakdown', column: 'plan' },
    kpi: null,
    rowsBehind: true,
    comparisonRows: null,
  },
  breakdown: 'plan',
  grain: 'month',
  grainFilter: 'grain',
}

const MARCH = '2026-03-01 00:00:00'

const segment: ChartPick = {
  x: { column: 'bucket', value: MARCH },
  series: { column: 'split', value: 'pro' },
  anchor,
}

describe('a click on a point of a widget broken down over time', () => {
  test('offers the rows behind the bucket and the value, the grain drill, and keeping the value', () => {
    const offer = pointOffer(segment, context('bar', BROKEN_DOWN))

    expect(offer.rowsBehind).toEqual([{ point: { x: MARCH, series: 'pro' }, label: null }])
    expect(offer.drill?.label).toBe('See Mar 2026 by week')
    expect(offer.only).toEqual([
      { kind: 'narrowing', label: 'Only pro', narrowing: { column: 'plan', value: 'pro' } },
    ])
  })

  test('"Only <value>" sets a select filter the widget reads that covers the value', () => {
    const byRegion = {
      ...BROKEN_DOWN,
      breakdown: 'region',
      narrowable: { ...BROKEN_DOWN.narrowable!, series: { kind: 'breakdown' as const, column: 'region' } },
      read: ['period', 'grain', 'region'],
    }
    const pick = { ...segment, series: { column: 'split', value: 'EMEA' } }

    expect(pointOffer(pick, context('bar', byRegion)).only).toEqual([
      { kind: 'filter', label: 'Only EMEA', filter: FILTERS[2]!, value: 'EMEA' },
    ])
  })

  test('"Only <value>" narrows when the covering filter is one the widget does not read', () => {
    const byRegion = {
      ...BROKEN_DOWN,
      breakdown: 'region',
      narrowable: { ...BROKEN_DOWN.narrowable!, series: { kind: 'breakdown' as const, column: 'region' } },
    }
    const pick = { ...segment, series: { column: 'split', value: 'EMEA' } }

    expect(pointOffer(pick, context('bar', byRegion)).only).toEqual([
      { kind: 'narrowing', label: 'Only EMEA', narrowing: { column: 'region', value: 'EMEA' } },
    ])
  })

  test('an empty value is kept as null, never through a filter', () => {
    const byRegion = {
      ...BROKEN_DOWN,
      breakdown: 'region',
      narrowable: { ...BROKEN_DOWN.narrowable!, series: { kind: 'breakdown' as const, column: 'region' } },
      read: ['period', 'grain', 'region'],
    }
    const pick = { ...segment, series: { column: 'split', value: null } }
    const offer = pointOffer(pick, context('bar', byRegion))

    expect(offer.only).toEqual([
      { kind: 'narrowing', label: 'Only (none)', narrowing: { column: 'region', value: null } },
    ])
    expect(offer.rowsBehind).toEqual([{ point: { x: MARCH, series: null }, label: null }])
  })

  test('"Other" of the five largest has rows behind and cannot be kept', () => {
    const pick = { ...segment, series: { column: 'split', value: 'Other' } }
    const offer = pointOffer(pick, context('bar', { ...BROKEN_DOWN, otherGrouped: true }))

    expect(offer.rowsBehind).toEqual([{ point: { x: MARCH, series: 'Other' }, label: null }])
    expect(offer.only).toEqual([])
  })

  test('a plan named Other is kept like any value when nothing was grouped', () => {
    const pick = { ...segment, series: { column: 'split', value: 'Other' } }

    expect(pointOffer(pick, context('bar', BROKEN_DOWN)).only).toHaveLength(1)
  })

  test('a click on a line picks the bucket: rows behind are offered for each series there', () => {
    const pick: ChartPick = { x: { column: 'bucket', value: MARCH }, anchor }
    const offer = pointOffer(pick, context('line', BROKEN_DOWN))

    expect(offer.rowsBehind).toEqual([
      { point: { x: MARCH, series: 'pro' }, label: 'Pro' },
      { point: { x: MARCH, series: 'starter' }, label: 'starter' },
    ])
    expect(offer.only).toEqual([])
  })

  test('a click on a legend entry keeps the value and has no rows behind', () => {
    const pick: ChartPick = { series: { column: 'split', value: 'pro' }, anchor }
    const offer = pointOffer(pick, context('line', BROKEN_DOWN))

    expect(offer.rowsBehind).toEqual([])
    expect(offer.drill).toBeNull()
    expect(offer.only.map((only) => only.label)).toEqual(['Only pro'])
  })

  test('with no breakdown in effect the bucket alone is the point', () => {
    const total = {
      ...BROKEN_DOWN,
      seriesColumn: undefined,
      series: [{ value: undefined, label: 'Revenue' }],
      breakdown: null,
      narrowable: { ...BROKEN_DOWN.narrowable!, series: null },
    }
    const pick: ChartPick = { x: { column: 'bucket', value: MARCH }, anchor }

    expect(pointOffer(pick, context('line', total)).rowsBehind).toEqual([
      { point: { x: MARCH }, label: null },
    ])
  })
})

describe('a click on a point, by widget type and declaration', () => {
  const byRegion: Partial<PointContext> = {
    widget: widget('pie', { x: 'region', y: 'revenue' }),
    rowsBehind: true,
    resolvedX: 'region',
    narrowable: {
      x: { kind: 'column', column: 'region' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    },
  }
  const emea: ChartPick = { x: { column: 'region', value: 'EMEA' }, anchor }

  test('a category has rows behind and is kept by its column of the widget rows', () => {
    const offer = pointOffer(emea, context('pie', byRegion))

    expect(offer.rowsBehind).toEqual([{ point: { x: 'EMEA' }, label: null }])
    expect(offer.drill).toBeNull()
    expect(offer.only).toEqual([
      { kind: 'narrowing', label: 'Only EMEA', narrowing: { column: 'region', value: 'EMEA' } },
    ])
  })

  test('a category named by a label keeps its value and shows its label', () => {
    const labelled = {
      ...byRegion,
      widget: widget('funnel', { x: 'region', columns: { EMEA: { label: 'Europe' } } }),
    }

    expect(pointOffer(emea, context('funnel', labelled)).only).toEqual([
      { kind: 'narrowing', label: 'Only Europe', narrowing: { column: 'region', value: 'EMEA' } },
    ])
  })

  test('the "Other" a limit sums has nothing to offer, and says why', () => {
    const limited = { ...byRegion, widget: widget('bar', { x: 'region', limit: 3 }) }
    const other: ChartPick = { x: { column: 'region', value: 'Other' }, anchor }
    const offer = pointOffer(other, context('bar', limited))

    expect(offer.rowsBehind).toEqual([])
    expect(offer.only).toEqual([])
    expect(offer.note).toContain('top 3')
  })

  test('a pivot cell has rows behind, and each of its labels can be kept', () => {
    const pivot: Partial<PointContext> = {
      widget: widget('pivot', { x: 'region', series: 'plan', y: 'revenue' }),
      rowsBehind: true,
      seriesColumn: 'plan',
      resolvedX: 'region',
      narrowable: {
        x: { kind: 'column', column: 'region' },
        series: { kind: 'column', column: 'plan' },
        kpi: null,
        rowsBehind: true,
        comparisonRows: null,
      },
    }
    const cell: ChartPick = { ...emea, series: { column: 'plan', value: 'pro' } }
    const offer = pointOffer(cell, context('pivot', pivot))

    expect(offer.rowsBehind).toEqual([{ point: { x: 'EMEA', series: 'pro' }, label: null }])
    expect(offer.only.map((only) => only.label)).toEqual(['Only EMEA', 'Only pro'])
  })

  test("a KPI's number is the point for its rows, and nothing else", () => {
    const kpi: Partial<PointContext> = {
      rowsBehind: true,
      narrowable: { x: null, series: null, kpi: 'all', rowsBehind: true, comparisonRows: null },
    }
    const offer = pointOffer({ anchor }, context('kpi', kpi))

    expect(offer.rowsBehind).toEqual([{ point: {}, label: null }])
    expect(offer.drill).toBeNull()
    expect(offer.only).toEqual([])
  })

  test("a KPI's comparison value is a point of its own, with the comparison period's rows behind it", () => {
    const compared: Partial<PointContext> = {
      rowsBehind: true,
      comparisonRows: true,
      narrowable: { x: null, series: null, kpi: 'all', rowsBehind: true, comparisonRows: 'previous' },
    }
    const offer = pointOffer({ comparison: true, anchor }, context('kpi', compared))

    expect(offer.rowsBehind).toEqual([{ point: { comparison: true }, label: null }])
    expect(pointOffer({ anchor }, context('kpi', compared)).rowsBehind).toEqual([{ point: {}, label: null }])
  })

  test("a comparison value has no rows behind where the KPI's query doesn't read the comparison rows", () => {
    const uncompared: Partial<PointContext> = {
      rowsBehind: true,
      narrowable: { x: null, series: null, kpi: 'all', rowsBehind: true, comparisonRows: null },
    }

    expect(pointOffer({ comparison: true, anchor }, context('kpi', uncompared)).rowsBehind).toEqual([])
  })

  test('a widget that declares nothing offers no rows, and keeps a value only through a filter', () => {
    const plain = { widget: widget('bar', { x: 'region' }), resolvedX: 'region' }

    expect(pointOffer(emea, context('bar', plain))).toEqual({
      note: null,
      rowsBehind: [],
      drill: null,
      only: [],
    })
    expect(pointOffer(emea, context('bar', { ...plain, read: ['region'] })).only).toEqual([
      { kind: 'filter', label: 'Only EMEA', filter: FILTERS[2]!, value: 'EMEA' },
    ])
  })

  test('a breakdown without widget rows has no rows behind and cannot be narrowed', () => {
    const ratio = { ...BROKEN_DOWN, rowsBehind: false, narrowable: NOTHING }
    const offer = pointOffer(segment, context('bar', ratio))

    expect(offer.rowsBehind).toEqual([])
    expect(offer.only).toEqual([])
    expect(offer.drill).not.toBeNull()
  })

  test('a table has no points', () => {
    expect(pointsWithRows(emea, { ...context('table', byRegion), widget: widget('table') })).toEqual([])
  })

  test('a cohort cell has rows behind as a pivot cell does', () => {
    const cohort: Partial<PointContext> = {
      widget: widget('cohort', { x: 'cohort_month', series: 'period', y: 'retained' }),
      rowsBehind: true,
      seriesColumn: 'period',
      resolvedX: 'cohort_month',
    }
    const cell: ChartPick = {
      x: { column: 'cohort_month', value: '2026-01-01' },
      series: { column: 'period', value: 2 },
      anchor,
    }

    expect(pointsWithRows(cell, context('cohort', cohort))).toEqual([
      { point: { x: '2026-01-01', series: 2 }, label: null },
    ])
  })

  test('a scatter point is one row named by its label: no rows behind, and kept only through a filter on that column', () => {
    const company: DashboardFilter = { id: 'company', label: 'Company', type: 'select' }
    const scatter: Partial<PointContext> = {
      widget: widget('scatter', { x: 'cycle_days', y: 'amount', label: 'company' }),
      rowsBehind: true,
      resolvedX: 'cycle_days',
      narrowable: {
        x: { kind: 'column', column: 'cycle_days' },
        series: null,
        kpi: null,
        rowsBehind: true,
        comparisonRows: null,
      },
    }
    const acme: ChartPick = { x: { column: 'company', value: 'Acme' }, anchor }

    expect(pointOffer(acme, context('scatter', scatter))).toEqual({
      note: null,
      rowsBehind: [],
      drill: null,
      only: [],
    })
    const filtered = { ...scatter, filters: [...FILTERS, company], read: ['company'] }
    expect(pointOffer(acme, context('scatter', filtered)).only).toEqual([
      { kind: 'filter', label: 'Only Acme', filter: company, value: 'Acme' },
    ])
  })
})

describe('how an open point is named', () => {
  test('a bucket by its grain, a value by its label, an empty value as on a dashboard', () => {
    const revenue = widget('bar', { columns: { pro: { label: 'Pro' } } })

    expect(pointTitle({ x: MARCH, series: 'pro' }, revenue, 'month')).toBe('Mar 2026 · Pro')
    expect(pointTitle({ x: 'EMEA', series: null }, revenue, null)).toBe('EMEA · (none)')
    expect(pointTitle({ x: 'EMEA' }, revenue, null)).toBe('EMEA')
  })

  test("a KPI's number by the widget", () => {
    expect(pointTitle({}, widget('kpi'), null)).toBe('Revenue')
  })

  test("a KPI's comparison value by the widget and what it is", () => {
    expect(pointTitle({ comparison: true }, widget('kpi'), null)).toBe('Revenue · comparison period')
  })
})

describe('what "Copy value" copies', () => {
  const won: Result = {
    columns: [{ name: 'value', type: 'DOUBLE', kind: 'number' }],
    rows: [{ value: 1234.567 }],
  }
  const kpi = widget('kpi', { format: 'currency' })

  test('the values of a clicked point', () => {
    expect(pointCopyText(segment, widget('bar'), null, 'USD')).toBe(`${MARCH} · pro`)
  })

  test("a KPI's number in full, as a click on a number that is not a point copies it", () => {
    expect(pointCopyText({ anchor }, kpi, won, 'USD')).toBe('$1,234.567')
  })

  test("nothing for a KPI's comparison value, or a number that is not there", () => {
    expect(pointCopyText({ comparison: true, anchor }, kpi, won, 'USD')).toBeNull()
    expect(pointCopyText({ anchor }, kpi, { ...won, rows: [{ value: null }] }, 'USD')).toBeNull()
    expect(pointCopyText({ anchor }, kpi, null, 'USD')).toBeNull()
  })
})

describe('point actions under Comparison and Calculation', () => {
  const singleSeries: Partial<PointContext> = {
    widget: widget('line', { x: 'day', y: 'revenue' }),
    rowsBehind: true,
    resolvedX: 'day',
    narrowable: {
      x: { kind: 'bucket', column: 'created_at' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    },
    grain: 'day',
    grainFilter: 'grain',
  }

  const paceComparison: ExploreComparisonData = {
    kind: 'previous',
    period: { first: day('2026-11-01'), last: day('2026-11-02') },
    fullPeriod: { first: day('2026-11-01'), last: day('2026-11-03') },
    paceTarget: 420,
    points: [
      {
        bucket: day('2026-12-01'),
        comparisonBucket: day('2026-11-01'),
        comparisonValue: 90,
        delta: 10,
        deltaPercent: 10 / 90,
        paceTail: false,
      },
      {
        bucket: day('2026-12-02'),
        comparisonBucket: day('2026-11-02'),
        comparisonValue: 200,
        delta: 30,
        deltaPercent: 0.15,
        paceTail: false,
      },
      {
        bucket: day('2026-12-03'),
        comparisonBucket: day('2026-11-03'),
        comparisonValue: 420,
        delta: null,
        deltaPercent: null,
        paceTail: true,
      },
    ],
  }

  test('under Cumulative or Rolling average labels Rows behind for that individual bucket', () => {
    const pick: ChartPick = { x: { column: 'day', value: '2026-12-02' }, anchor }

    const cumOffer = pointOffer(
      pick,
      context('line', { ...singleSeries, calculation: { kind: 'cumulative' } }),
    )
    expect(cumOffer.rowsBehind).toEqual([
      { point: { x: '2026-12-02' }, label: null, actionLabel: 'Rows in Dec 2' },
    ])

    const rollOffer = pointOffer(
      pick,
      context('line', { ...singleSeries, calculation: { kind: 'rolling', window: 7 } }),
    )
    expect(rollOffer.rowsBehind).toEqual([
      { point: { x: '2026-12-02' }, label: null, actionLabel: 'Rows in Dec 2' },
    ])

    const brokenLineOffer = pointOffer(
      { x: { column: 'bucket', value: MARCH }, anchor },
      context('line', { ...BROKEN_DOWN, calculation: { kind: 'cumulative' } }),
    )
    expect(brokenLineOffer.rowsBehind).toEqual([
      { point: { x: MARCH, series: 'pro' }, label: 'Pro', actionLabel: 'Rows in Mar 2026' },
      { point: { x: MARCH, series: 'starter' }, label: 'starter', actionLabel: 'Rows in Mar 2026' },
    ])
  })

  test('a pace-tail bucket offers no Rows behind, drill or narrowing', () => {
    const tailPick: ChartPick = { x: { column: 'day', value: '2026-12-03' }, anchor }
    const offer = pointOffer(
      tailPick,
      context('line', {
        ...singleSeries,
        calculation: { kind: 'cumulative' },
        comparisonData: paceComparison,
      }),
    )

    expect(offer.rowsBehind).toEqual([])
    expect(offer.drill).toBeNull()
    expect(offer.only).toEqual([])
  })

  test('a comparison bar or point on a time chart offers no Rows behind and names the comparison period in its title', () => {
    const compPick: ChartPick = { x: { column: 'day', value: '2026-12-01' }, comparison: true, anchor }
    const offer = pointOffer(
      compPick,
      context('bar', {
        ...singleSeries,
        widget: widget('bar', { x: 'day', y: 'revenue' }),
        comparisonData: paceComparison,
      }),
    )

    expect(offer.rowsBehind).toEqual([])
    expect(offer.drill).toBeNull()
    expect(offer.only).toEqual([])
    expect(pointTitle({ x: '2026-12-01', comparison: true }, widget('bar'), 'day')).toBe(
      'Dec 1 · comparison period',
    )
  })
})
