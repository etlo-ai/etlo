import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import type { DashboardFilter } from '~/lib/engine'
import {
  dateLabel,
  filterReading,
  hasSqlSelectFilter,
  needsFilterOptionLabels,
  resolvedPresetSpan,
  shownFilters,
  staticFilterOptions,
} from './filter-reading'

const period: DashboardFilter = {
  id: 'period',
  label: 'Period',
  type: 'date_range',
  default: 'last_365_days',
}
const owner: DashboardFilter = { id: 'owner', label: 'Owner', type: 'select', options: ['Ada'] }
const medium: DashboardFilter = {
  id: 'medium',
  label: 'Medium',
  type: 'select',
  default: 'paper',
  options: [{ value: 'paper', label: 'Paper' }, { value: 'mtgo', label: 'MTGO' }, 'arena'],
}
const finish: DashboardFilter = {
  id: 'finish',
  label: 'Price finish',
  type: 'select',
  default: 'nonfoil',
  options: "select 'nonfoil' as value, 'Nonfoil' as label",
}
const problem = `Filter "period": "last_365_days" isn't a date preset (…) or a range like 2026-01-01..2026-03-31`

describe('a filter the engine found a problem with', () => {
  test("carries the engine's message, and the other filters carry none", () => {
    const shown = shownFilters([period, owner], {}, undefined, null, { period: problem })
    expect(shown.map((filter) => [filter.filter.id, filter.problem])).toEqual([
      ['period', problem],
      ['owner', null],
    ])
  })

  test('a period no preset or range names reads as it was typed', () => {
    const [shown] = shownFilters([period], {}, undefined, null, { period: problem })
    expect(filterReading(shown!)).toEqual({ text: 'last_365_days', active: true })
    expect(dateLabel('last_365_days')).toBe('last_365_days')
  })
})

describe('resolvedPresetSpan', () => {
  const today = parseDay('2026-11-30')!

  test('formats the resolved calendar dates for rolling and calendar presets', () => {
    expect(resolvedPresetSpan('last_30_days', today)).toBe('Nov 1 – Nov 30, 2026')
    expect(resolvedPresetSpan('this_quarter', today)).toBe('Oct 1 – Dec 31, 2026')
    expect(resolvedPresetSpan('last_12_months', today)).toBe('Dec 1, 2025 – Nov 30, 2026')
  })

  test('formats single-day spans without repeating the date and calendar weeks across months', () => {
    expect(resolvedPresetSpan('this_week', today)).toBe('Nov 30 – Dec 6, 2026')
    expect(resolvedPresetSpan('year_to_date', parseDay('2026-01-01')!)).toBe('Jan 1, 2026')
  })

  test('returns null for all_time, fixed ranges, null, and unrecognized values', () => {
    expect(resolvedPresetSpan('all_time', today)).toBeNull()
    expect(resolvedPresetSpan('2026-11-01..2026-11-30', today)).toBeNull()
    expect(resolvedPresetSpan(null, today)).toBeNull()
    expect(resolvedPresetSpan('last_365_days', today)).toBeNull()
  })
})

describe('select filter options before the options query settles', () => {
  test('static select options carry their labels immediately and override stale cached options', () => {
    expect(staticFilterOptions(medium)).toEqual({
      options: [
        { value: 'paper', label: 'Paper' },
        { value: 'mtgo', label: 'MTGO' },
        { value: 'arena', label: 'arena' },
      ],
      error: null,
    })
    expect(staticFilterOptions(finish)).toBeUndefined()
    expect(staticFilterOptions(period)).toBeUndefined()

    const [shown] = shownFilters([medium], {}, undefined, null, {})
    expect(filterReading(shown!)).toEqual({ text: 'Paper', active: true })

    const staleCache = {
      medium: { options: [{ value: 'paper', label: 'Old Paper' }], error: null },
    }
    const [updated] = shownFilters([medium], {}, staleCache, null, {})
    expect(filterReading(updated!)).toEqual({ text: 'Paper', active: true })
  })

  test('only SQL-backed select filters with 1–2 chosen values wait on filterOptions for labels', () => {
    expect(hasSqlSelectFilter([period, medium])).toBe(false)
    expect(hasSqlSelectFilter([period, finish])).toBe(true)

    expect(needsFilterOptionLabels([period, medium], {})).toBe(false)
    expect(needsFilterOptionLabels([finish], {})).toBe(true)
    expect(needsFilterOptionLabels([finish], { finish: ['nonfoil', 'foil'] })).toBe(true)
    expect(needsFilterOptionLabels([finish], { finish: ['nonfoil', 'foil', 'etched'] })).toBe(false)
    expect(needsFilterOptionLabels([finish], { finish: null })).toBe(false)
    expect(needsFilterOptionLabels([{ ...finish, default: undefined }], {})).toBe(false)
    expect(needsFilterOptionLabels([{ ...finish, default: undefined }], { finish: 'foil' })).toBe(true)
    expect(needsFilterOptionLabels([finish], { finish: [null] })).toBe(false)
    expect(needsFilterOptionLabels([finish], { finish: { exclude: [null] } })).toBe(false)
    expect(needsFilterOptionLabels([finish], { finish: { exclude: ['nonfoil'] } })).toBe(true)
    expect(needsFilterOptionLabels([finish], { finish: { exclude: ['nonfoil', 'foil'] } })).toBe(false)
  })
})

describe('select exclude and (none) reading formatter', () => {
  const region: DashboardFilter = {
    id: 'region',
    label: 'Region',
    type: 'select',
    multiple: true,
    options: 'select distinct region from deals',
  }
  const options = {
    region: {
      options: [
        { value: 'emea', label: 'EMEA' },
        { value: 'internal', label: 'Internal' },
        { value: null, label: '(none)' },
      ],
      error: null,
    },
  }

  test('formats include (none), mixed include, exclude single, exclude (none), exclude multiple, and empty exclude', () => {
    const read = (value: Parameters<typeof shownFilters>[1][string]) =>
      filterReading(shownFilters([region], { region: value }, options, null, {})[0]!)

    expect(read([null])).toEqual({ text: '(none)', active: true })
    expect(read(['emea', null])).toEqual({ text: 'EMEA, (none)', active: true })
    expect(read(['emea', 'internal', null])).toEqual({ text: '3 selected', active: true })
    expect(read({ exclude: ['internal'] })).toEqual({ text: 'not Internal', active: true })
    expect(read({ exclude: [null] })).toEqual({ text: 'not (none)', active: true })
    expect(read({ exclude: ['internal', null] })).toEqual({ text: 'not 2 selected', active: true })
    expect(read({ exclude: [] })).toEqual({ text: 'All', active: false })
  })
})

describe('text and number operator reading formatter', () => {
  const deal: DashboardFilter = { id: 'deal', label: 'Deal', type: 'text' }
  const amount: DashboardFilter = { id: 'amount', label: 'Amount', type: 'number' }

  test('formats every text operator condition and scalar value', () => {
    const read = (value: Parameters<typeof shownFilters>[1][string]) =>
      filterReading(shownFilters([deal], { deal: value }, undefined, null, {})[0]!)

    expect(read(null)).toEqual({ text: 'Any', active: false })
    expect(read('acme')).toEqual({ text: 'acme', active: true })
    expect(read({ op: 'is', value: 'acme' })).toEqual({ text: 'acme', active: true })
    expect(read({ op: 'is_not', value: 'acme' })).toEqual({ text: 'not acme', active: true })
    expect(read({ op: 'contains', value: 'acme' })).toEqual({ text: 'contains acme', active: true })
    expect(read({ op: 'does_not_contain', value: 'test' })).toEqual({
      text: 'does not contain test',
      active: true,
    })
    expect(read({ op: 'starts_with', value: 'acme' })).toEqual({ text: 'starts with acme', active: true })
    expect(read({ op: 'is_empty' })).toEqual({ text: 'is empty', active: true })
    expect(read({ op: 'is_not_empty' })).toEqual({ text: 'is not empty', active: true })
  })

  test('formats every number operator condition, between bounds, and scalar value', () => {
    const read = (value: Parameters<typeof shownFilters>[1][string]) =>
      filterReading(shownFilters([amount], { amount: value }, undefined, null, {})[0]!)

    expect(read(null)).toEqual({ text: 'Any', active: false })
    expect(read(5000)).toEqual({ text: '5,000', active: true })
    expect(read({ op: 'eq', value: 5000 })).toEqual({ text: '5,000', active: true })
    expect(read({ op: 'neq', value: 5000 })).toEqual({ text: '≠ 5,000', active: true })
    expect(read({ op: 'gt', value: 5000 })).toEqual({ text: '> 5,000', active: true })
    expect(read({ op: 'gte', value: 5000 })).toEqual({ text: '≥ 5,000', active: true })
    expect(read({ op: 'lt', value: 100 })).toEqual({ text: '< 100', active: true })
    expect(read({ op: 'lte', value: 500 })).toEqual({ text: '≤ 500', active: true })
    expect(read({ op: 'between', min: 100, max: 500 })).toEqual({ text: '100 – 500', active: true })
    expect(read({ op: 'between', min: 100, max: null })).toEqual({ text: '≥ 100', active: true })
    expect(read({ op: 'between', min: null, max: 500 })).toEqual({ text: '≤ 500', active: true })
    expect(read({ op: 'between', min: null, max: null })).toEqual({ text: 'Any', active: false })
    expect(read({ op: 'is_empty' })).toEqual({ text: 'is empty', active: true })
    expect(read({ op: 'is_not_empty' })).toEqual({ text: 'is not empty', active: true })
    expect(read({ op: 'gt', value: 0.125 })).toEqual({ text: '> 0.125', active: true })
  })

  test('falls back safely to Any instead of returning undefined on malformed or unknown-op condition objects', () => {
    const malformed = [
      { op: 'typo', value: 'acme' },
      { op: 'toString', value: 1 },
      { op: 'contains' },
      { op: 'contains', value: 123 },
      { op: 'gte', value: '100' },
      { op: 'gte', value: Number.NaN },
      { op: 'between', min: 'bad', max: 10 },
      { op: 'between', min: 10 },
      {},
    ]
    for (const bad of malformed) {
      expect(
        filterReading({
          filter: deal,
          value: bad as never,
          labels: undefined,
          resolvedGrain: null,
          problem: null,
        }),
      ).toEqual({ text: 'Any', active: false })
      expect(
        filterReading({
          filter: amount,
          value: bad as never,
          labels: undefined,
          resolvedGrain: null,
          problem: null,
        }),
      ).toEqual({ text: 'Any', active: false })
    }
  })
})
