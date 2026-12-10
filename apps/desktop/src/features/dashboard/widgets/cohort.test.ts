import { describe, expect, test } from 'bun:test'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import { cohortCellTitle, cohortGrid, cohortHeat } from './cohort'

type Result = NonNullable<WidgetData['result']>

const widget: WidgetDef = {
  id: 'retention',
  title: 'Monthly retention',
  type: 'cohort',
  x: 'cohort_month',
  series: 'month_offset',
  y: 'retention',
  size: 'signups',
  sql: '',
}

function result(rows: Result['rows']): Result {
  return {
    columns: [
      { name: 'cohort_month', type: 'DATE', kind: 'date' },
      { name: 'month_offset', type: 'BIGINT', kind: 'number' },
      { name: 'retention', type: 'DOUBLE', kind: 'number' },
      { name: 'signups', type: 'BIGINT', kind: 'number' },
    ],
    rows,
  }
}

const triangle = [
  { cohort_month: '2026-01-01', month_offset: 0, retention: 1, signups: 1000 },
  { cohort_month: '2026-01-01', month_offset: 1, retention: 0.5, signups: 1000 },
  { cohort_month: '2026-01-01', month_offset: 2, retention: 0.4, signups: 1000 },
  { cohort_month: '2026-02-01', month_offset: 0, retention: 1, signups: 3000 },
  { cohort_month: '2026-02-01', month_offset: 1, retention: 0.7, signups: 3000 },
  { cohort_month: '2026-03-01', month_offset: 0, retention: 1, signups: 500 },
]

describe('cohortGrid periods', () => {
  test('numeric period offsets sort ascending, whatever order the query returns them in', () => {
    const shuffled = [
      { cohort_month: '2026-01-01', month_offset: 10, retention: 0.1, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: 2, retention: 0.4, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: '1', retention: 0.5, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: 0, retention: 1, signups: 10 },
    ]
    const grid = cohortGrid(widget, result(shuffled))
    expect(grid.periods.map((period) => period.label)).toEqual(['0', '1', '2', '10'])
    expect(grid.periods.map((period) => period.value)).toEqual([0, '1', 2, 10])
    expect(grid.rows[0]!.cells).toEqual([1, 0.5, 0.4, 0.1])
  })

  test('periods that are not all numbers keep the order they first appear in', () => {
    const named = [
      { cohort_month: '2026-01-01', month_offset: 'Week 2', retention: 0.4, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: 'Week 1', retention: 0.5, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: null, retention: 0.2, signups: 10 },
    ]
    const grid = cohortGrid(widget, result(named))
    expect(grid.periods.map((period) => period.label)).toEqual(['Week 2', 'Week 1', '(none)'])
  })

  test('a period takes its configured label, in the header and in a cell title', () => {
    const labelled = { ...widget, columns: { '1': { label: 'Month 1' } } }
    const grid = cohortGrid(labelled, result(triangle))
    expect(grid.periods.map((period) => period.label)).toEqual(['0', 'Month 1', '2'])
    expect(grid.periods.map((period) => period.title)).toEqual(['Period 0', 'Month 1', 'Period 2'])
  })
})

describe('cohortGrid rows', () => {
  test('cohorts keep the query order and read as their month', () => {
    const newestFirst = [triangle[5]!, triangle[3]!, triangle[0]!]
    const grid = cohortGrid(widget, result(newestFirst))
    expect(grid.rows.map((row) => row.label)).toEqual(['Mar 2026', 'Feb 2026', 'Jan 2026'])
    expect(grid.rows.map((row) => row.value)).toEqual(['2026-03-01', '2026-02-01', '2026-01-01'])
  })

  test('weekly cohorts read as their day, and cohorts that are not dates as they are', () => {
    const weekly = [
      { cohort_month: '2026-01-05', month_offset: 0, retention: 1, signups: 10 },
      { cohort_month: '2026-01-12', month_offset: 0, retention: 1, signups: 10 },
    ]
    expect(cohortGrid(widget, result(weekly)).rows.map((row) => row.label)).toEqual(['Jan 5', 'Jan 12'])
    const named = [
      { cohort_month: 'Organic', month_offset: 0, retention: 1, signups: 10 },
      { cohort_month: null, month_offset: 0, retention: 1, signups: 10 },
    ]
    expect(cohortGrid(widget, result(named)).rows.map((row) => row.label)).toEqual(['Organic', '(none)'])
  })

  test('a period the query has no row for, or a null, is a blank cell and never a zero', () => {
    const withNull = [
      ...triangle,
      { cohort_month: '2026-03-01', month_offset: 1, retention: null, signups: 500 },
    ]
    const grid = cohortGrid(widget, result(withNull))
    expect(grid.rows.map((row) => row.cells)).toStrictEqual([
      [1, 0.5, 0.4],
      [1, 0.7, undefined],
      [1, undefined, undefined],
    ])
    for (const row of grid.rows) {
      expect(row.cells.map((cell) => (cell === undefined ? 'blank' : cell))).toHaveLength(3)
    }
  })

  test('a real zero stays a zero', () => {
    const churned = [...triangle, { cohort_month: '2026-03-01', month_offset: 1, retention: 0, signups: 500 }]
    expect(cohortGrid(widget, result(churned)).rows[2]!.cells).toStrictEqual([1, 0, undefined])
  })

  test('a cohort without x, series or y is an error naming the widget', () => {
    expect(() => cohortGrid({ ...widget, x: undefined }, result(triangle))).toThrow(
      'cohort widget "retention" needs x and y',
    )
    expect(() => cohortGrid({ ...widget, series: undefined }, result(triangle))).toThrow(
      'cohort widget "retention" needs series',
    )
  })
})

describe('cohortGrid size', () => {
  test('each cohort takes its first finite size, and the sizes add up to the total', () => {
    const uneven = [
      { cohort_month: '2026-01-01', month_offset: 0, retention: 1, signups: null },
      { cohort_month: '2026-01-01', month_offset: 1, retention: 0.5, signups: 1000 },
      { cohort_month: '2026-01-01', month_offset: 2, retention: 0.4, signups: 900 },
      { cohort_month: '2026-02-01', month_offset: 0, retention: 1, signups: 3000 },
      { cohort_month: '2026-03-01', month_offset: 0, retention: 1, signups: null },
    ]
    const grid = cohortGrid(widget, result(uneven))
    expect(grid.rows.map((row) => row.size)).toEqual([1000, 3000, null])
    expect(grid.size).toEqual({ label: 'Size', total: 4000, print: {} })
  })

  test('the size column prints as its own count, not as the widget’s percent', () => {
    const styled = {
      ...widget,
      format: 'percent' as const,
      columns: { signups: { label: 'Signups', compact: true } },
    }
    expect(cohortGrid(styled, result(triangle)).size).toEqual({
      label: 'Signups',
      total: 4500,
      print: { compact: true },
    })
  })

  test('a cohort without a size column has no size', () => {
    const grid = cohortGrid({ ...widget, size: undefined }, result(triangle))
    expect(grid.size).toBeNull()
    expect(grid.rows.map((row) => row.size)).toEqual([null, null, null])
  })
})

describe('cohortGrid format and heat', () => {
  test('cells print as percent unless the widget or its value column says otherwise', () => {
    expect(cohortGrid(widget, result(triangle)).print.format).toBe('percent')
    expect(cohortGrid({ ...widget, format: 'currency' }, result(triangle)).print.format).toBe('currency')
    expect(
      cohortGrid({ ...widget, columns: { retention: { format: 'number' } } }, result(triangle)).print.format,
    ).toBe('number')
    expect(cohortGrid({ ...widget, decimals: 1 }, result(triangle)).print).toMatchObject({
      format: 'percent',
      decimals: 1,
    })
  })

  test('a percent cohort is shaded on the whole 0 to 1 scale, clamped, not stretched over its own values', () => {
    const narrow = [
      { cohort_month: '2026-01-01', month_offset: 0, retention: 0.4, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: 1, retention: 0.2, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: 2, retention: 1.3, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: 3, retention: -0.1, signups: 10 },
    ]
    const grid = cohortGrid(widget, result(narrow))
    expect(grid.range).toEqual({ min: 0, max: 1 })
    expect(grid.rows[0]!.cells.map((cell) => cohortHeat(cell, grid))).toEqual([0.4, 0.2, 1, 0])
    expect(cohortHeat(undefined, grid)).toBeNull()
  })

  test('a cohort of plain numbers or money is shaded from its lowest to its highest value', () => {
    const revenue = [
      { cohort_month: '2026-01-01', month_offset: 0, retention: 200, signups: 10 },
      { cohort_month: '2026-01-01', month_offset: 1, retention: 400, signups: 10 },
      { cohort_month: '2026-02-01', month_offset: 0, retention: 300, signups: 10 },
    ]
    const grid = cohortGrid({ ...widget, format: 'currency' }, result(revenue))
    expect(grid.range).toEqual({ min: 200, max: 400 })
    expect(cohortHeat(300, grid)).toBe(0.5)
    expect(cohortHeat(undefined, grid)).toBeNull()
  })

  test('heat: false leaves every cell unshaded', () => {
    const grid = cohortGrid({ ...widget, heat: false }, result(triangle))
    expect(grid.range).toBeNull()
    expect(cohortHeat(0.5, grid)).toBeNull()
  })
})

describe('cohortGrid average', () => {
  test('with a size column, each period averages its cohorts weighted by their size', () => {
    const grid = cohortGrid(widget, result(triangle))
    expect(grid.average).toStrictEqual([1, (0.5 * 1000 + 0.7 * 3000) / 4000, 0.4])
  })

  test('a cohort without a positive size stays out of a weighted average', () => {
    const unsized = [
      ...triangle,
      { cohort_month: '2026-04-01', month_offset: 0, retention: 0.2, signups: 0 },
      { cohort_month: '2026-05-01', month_offset: 0, retention: 0.2, signups: null },
    ]
    expect(cohortGrid(widget, result(unsized)).average![0]).toBe(1)
  })

  test('without a size column, or with no positive size at all, each period is a plain mean', () => {
    const mean = [1, (0.5 + 0.7) / 2, 0.4]
    expect(cohortGrid({ ...widget, size: undefined }, result(triangle)).average).toStrictEqual(mean)
    const sizeless = triangle.map((row) => ({ ...row, signups: 0 }))
    expect(cohortGrid(widget, result(sizeless)).average).toStrictEqual(mean)
  })

  test('a period no cohort has reached has a blank average', () => {
    const withNull = [
      ...triangle,
      { cohort_month: '2026-03-01', month_offset: 3, retention: null, signups: 500 },
    ]
    expect(cohortGrid(widget, result(withNull)).average).toStrictEqual([
      1,
      (0.5 * 1000 + 0.7 * 3000) / 4000,
      0.4,
      undefined,
    ])
  })

  test('totals: false drops the average row and keeps the total size', () => {
    const grid = cohortGrid({ ...widget, totals: false }, result(triangle))
    expect(grid.average).toBeNull()
    expect(grid.size?.total).toBe(4500)
  })
})

describe('cohortCellTitle', () => {
  test('a percent cell of a sized cohort says how many of the cohort it is', () => {
    const sized = [{ cohort_month: '2026-01-01', month_offset: 3, retention: 0.42, signups: 1420 }]
    const grid = cohortGrid(widget, result(sized))
    expect(cohortCellTitle(grid, grid.rows[0]!, 0)).toBe('Jan 2026 · Period 3 · 42% · 596 of 1,420')
  })

  test('a cell without a cohort size, or of a cohort that is not a percent, says its value alone', () => {
    const unsized = cohortGrid({ ...widget, size: undefined }, result(triangle))
    expect(cohortCellTitle(unsized, unsized.rows[0]!, 1)).toBe('Jan 2026 · Period 1 · 50%')
    const spend = [{ cohort_month: '2026-01-01', month_offset: 1, retention: 1250, signups: 1420 }]
    const revenue = cohortGrid({ ...widget, format: 'currency' }, result(spend))
    expect(cohortCellTitle(revenue, revenue.rows[0]!, 0, 'EUR')).toBe('Jan 2026 · Period 1 · €1,250')
  })

  test('a title spells a shortened value out in full', () => {
    const spend = [{ cohort_month: '2026-01-01', month_offset: 1, retention: 29_464, signups: 14_200 }]
    const short = cohortGrid({ ...widget, format: 'currency', compact: true }, result(spend))
    expect(cohortCellTitle(short, short.rows[0]!, 0)).toBe('Jan 2026 · Period 1 · $29,464')
    const sized = cohortGrid({ ...widget, columns: { signups: { compact: true } } }, result(spend))
    expect(cohortCellTitle(sized, sized.rows[0]!, 0)).toContain(' of 14,200')
  })

  test('a blank cell has no title', () => {
    const grid = cohortGrid(widget, result(triangle))
    expect(cohortCellTitle(grid, grid.rows[2]!, 2)).toBeUndefined()
  })
})
