import { describe, expect, test } from 'bun:test'
import type { DashboardFilter } from '~/lib/engine'
import { finerGrain, grainDrill } from './grain-drill'

const period: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }
const grain: DashboardFilter = { id: 'grain', label: 'Grain', type: 'grain', default: 'month' }

describe('the next finer grain', () => {
  test('descends year, quarter, month, week, day and stops at day', () => {
    expect(finerGrain('year')).toBe('quarter')
    expect(finerGrain('quarter')).toBe('month')
    expect(finerGrain('month')).toBe('week')
    expect(finerGrain('week')).toBe('day')
    expect(finerGrain('day')).toBeNull()
  })
})

describe('the drill a bucket offers', () => {
  test('names the bucket and the next grain, and writes the period and the grain', () => {
    const drill = grainDrill('2026-03-01 00:00:00', { grain: 'month', grainFilter: 'grain' }, [period, grain])
    expect(drill).toEqual({
      label: 'See Mar 2026 by week',
      values: { period: '2026-03-01..2026-03-31', grain: 'week' },
    })
    expect(grainDrill('2026-01-01', { grain: 'year', grainFilter: 'grain' }, [period, grain])?.label).toBe(
      'See 2026 by quarter',
    )
    expect(grainDrill('2026-07-01', { grain: 'quarter', grainFilter: 'grain' }, [period, grain])).toEqual({
      label: 'See Q3 2026 by month',
      values: { period: '2026-07-01..2026-09-30', grain: 'month' },
    })
  })

  test('a week says which week it is', () => {
    expect(grainDrill('2026-03-16', { grain: 'week', grainFilter: 'grain' }, [period, grain])).toEqual({
      label: 'See week of Mar 16 by day',
      values: { period: '2026-03-16..2026-03-22', grain: 'day' },
    })
  })

  test('nothing at day, on a widget without a grain, or for a value that is no bucket', () => {
    expect(grainDrill('2026-03-16', { grain: 'day', grainFilter: 'grain' }, [period, grain])).toBeNull()
    expect(grainDrill('2026-03-16', { grain: null, grainFilter: null }, [period, grain])).toBeNull()
    expect(grainDrill('Ada', { grain: 'month', grainFilter: 'grain' }, [period, grain])).toBeNull()
  })

  test('writes the date filter the grain follows, else the only date filter; several unfollowed offer nothing', () => {
    const created: DashboardFilter = { id: 'created', label: 'Created', type: 'date_range' }
    const follower = { ...grain, follows: 'created' }
    expect(
      grainDrill('2026-03-01', { grain: 'month', grainFilter: 'grain' }, [period, created, follower])?.values,
    ).toEqual({ created: '2026-03-01..2026-03-31', grain: 'week' })
    expect(
      grainDrill('2026-03-01', { grain: 'month', grainFilter: 'grain' }, [period, created, grain]),
    ).toBeNull()
    expect(grainDrill('2026-03-01', { grain: 'month', grainFilter: 'grain' }, [grain])).toBeNull()
  })
})
