import { describe, expect, test } from 'bun:test'
import {
  filterIgnoredIds,
  ignoresFiltersProblem,
  isFilterIgnored,
  normalizeIgnoresFilters,
  pruneIgnoredFilter,
  stripIgnoredFilterValues,
} from './ignores-filters.ts'
import type { DashboardFilter, WidgetDef } from './types.ts'

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'kpi',
  sql: 'select 1 as value',
  ...overrides,
})

describe('ignoresFiltersProblem', () => {
  const filters: DashboardFilter[] = [
    { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
    { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'NA'] },
  ]

  test('accepts boolean, omitted, and declared dashboard filter ids including metric widgets with pinned period', () => {
    expect(ignoresFiltersProblem(widget({}), filters)).toBeNull()
    expect(ignoresFiltersProblem(widget({ ignoresFilters: true }), filters)).toBeNull()
    expect(ignoresFiltersProblem(widget({ ignoresFilters: false }), filters)).toBeNull()
    expect(ignoresFiltersProblem(widget({ ignoresFilters: ['period'] }), filters)).toBeNull()
    expect(
      ignoresFiltersProblem(
        widget({ metric: 'won_revenue', sql: undefined, period: 'all_time', ignoresFilters: ['period'] }),
        filters,
      ),
    ).toBeNull()
  })

  test('rejects unknown filter ids, duplicates, and empty arrays', () => {
    expect(ignoresFiltersProblem(widget({ ignoresFilters: ['missing'] }), filters)).toContain(
      'unknown filter "missing"',
    )
    expect(ignoresFiltersProblem(widget({ ignoresFilters: ['period', 'period'] }), filters)).toContain(
      'more than once',
    )
    expect(ignoresFiltersProblem(widget({ ignoresFilters: [] }), filters)).toContain('at least one filter id')
  })
})

describe('ignoresFilters helpers', () => {
  test('normalize, strip, filter, and prune boolean and array ignore lists', () => {
    expect(normalizeIgnoresFilters(undefined)).toBe(false)
    expect(normalizeIgnoresFilters(false)).toBe(false)
    expect(normalizeIgnoresFilters(true)).toBe(true)
    expect(normalizeIgnoresFilters([])).toBe(false)
    expect(normalizeIgnoresFilters(['region', 'period', 'region'])).toEqual(['period', 'region'])

    expect(isFilterIgnored(true, 'period')).toBe(true)
    expect(isFilterIgnored(['period'], 'period')).toBe(true)
    expect(isFilterIgnored(['period'], 'region')).toBe(false)

    const values: Record<string, string> = { period: 'last_7_days', region: 'EMEA' }
    expect(stripIgnoredFilterValues(true, values)).toEqual({})
    expect(stripIgnoredFilterValues(['period'], values)).toEqual({ region: 'EMEA' })
    expect(stripIgnoredFilterValues(false, values)).toBe(values)

    expect(filterIgnoredIds(true, ['period', 'region'])).toEqual([])
    expect(filterIgnoredIds(['period'], ['period', 'region'])).toEqual(['region'])

    expect(pruneIgnoredFilter(['period'], 'period')).toBeUndefined()
    expect(pruneIgnoredFilter(['period', 'region'], 'period')).toEqual(['region'])
    expect(pruneIgnoredFilter(true, 'period')).toBe(true)
  })
})
