import { expect, test } from 'bun:test'
import { ownBreakdown, type ExploreState } from '~/features/explore/explore-state'
import {
  exploreUrlReducer,
  startExploreUrl,
  type ExploreUrlEffect,
  type ExploreUrlEvent,
} from '~/features/explore/explore-url-reducer'

const OPEN: ExploreState = {
  filters: { region: ['US'] },
  breakdown: null,
  narrowings: [{ column: 'region', value: 'EMEA' }],
  type: undefined,
  point: { x: '2026-03-01 00:00:00', series: 'pro' },
  comparison: null,
  calculation: null,
}

function after(...events: ExploreUrlEvent[]) {
  const effects: ExploreUrlEffect[] = []
  const exec = (effect: ExploreUrlEffect) => void effects.push(effect)
  const start = startExploreUrl('sales', 'revenue', OPEN, ['the point'], exec)
  const state = events.reduce((current, event) => exploreUrlReducer(current, event, exec), start)
  return {
    cut: state.cut,
    suspendedComparison: state.suspendedComparison,
    unreadable: state.unreadable,
    effects,
  }
}

test('the view watches the URL from the start and rewrites it after every change', () => {
  const { effects } = after({ type: 'type-picked', chartType: 'line' })

  expect(effects).toEqual([{ type: 'watch-url' }, { type: 'replace-url' }])
})

test('a narrowing stays when the breakdown, the chart type or a filter value changes', () => {
  const { cut } = after(
    { type: 'breakdown-picked', breakdown: 'plan' },
    { type: 'type-picked', chartType: 'line' },
    { type: 'filters-replaced', filters: { grain: 'week' } },
    { type: 'filters-drilled', values: { period: '2026-03-01..2026-03-31' } },
  )

  expect(cut.narrowings).toEqual([{ column: 'region', value: 'EMEA' }])
  expect(cut.filters).toEqual({ grain: 'week', period: '2026-03-01..2026-03-31' })
})

test('narrowing to another value of the same column replaces the first', () => {
  const { cut } = after(
    { type: 'narrowing-kept', narrowing: { column: 'plan', value: 'pro' } },
    { type: 'narrowing-kept', narrowing: { column: 'Region', value: null } },
  )

  expect(cut.narrowings).toEqual([
    { column: 'plan', value: 'pro' },
    { column: 'Region', value: null },
  ])
})

test('removing a chip removes that narrowing alone', () => {
  const { cut } = after(
    { type: 'narrowing-kept', narrowing: { column: 'plan', value: 'pro' } },
    { type: 'narrowing-removed', column: 'region' },
  )

  expect(cut.narrowings).toEqual([{ column: 'plan', value: 'pro' }])
})

test('the open point closes when what it was a point of changes, and stays while only its look does', () => {
  expect(after({ type: 'type-picked', chartType: 'area' }).cut.point).toEqual(OPEN.point)
  expect(after({ type: 'narrowing-removed', column: 'region' }).cut.point).toEqual(OPEN.point)
  expect(
    after({ type: 'narrowing-kept', narrowing: { column: 'plan', value: 'pro' } }).cut.point,
  ).toBeUndefined()
  expect(after({ type: 'breakdown-picked', breakdown: null }).cut.point).toBeUndefined()
  expect(after({ type: 'filter-applied', filterId: 'region', value: ['EMEA'] }).cut.point).toBeUndefined()
  expect(after({ type: 'point-closed' }).cut.point).toBeUndefined()
})

test('dismissing the stale parts keeps the settled cut and forgets what could not be read', () => {
  const settled = { ...OPEN, narrowings: [] }
  const { cut, unreadable } = after({ type: 'stale-parts-dismissed', settled })

  expect(cut).toEqual(settled)
  expect(unreadable).toEqual([])
})

test('picking comparison and calculation updates the cut and closes any open point', () => {
  const result = after(
    { type: 'comparison-picked', comparison: 'previous' },
    { type: 'calculation-picked', calculation: { kind: 'cumulative' } },
  )

  expect(result.cut.comparison).toBe('previous')
  expect(result.cut.calculation).toEqual({ kind: 'cumulative' })
  expect(result.cut.point).toBeUndefined()
})

test('picking a breakdown suspends comparison and clearing breakdown restores it', () => {
  const suspended = after(
    { type: 'comparison-picked', comparison: 'year_ago' },
    { type: 'breakdown-picked', breakdown: 'region' },
  )
  expect(suspended.cut.comparison).toBeNull()
  expect(suspended.suspendedComparison).toBe('year_ago')

  const restored = after(
    { type: 'comparison-picked', comparison: 'year_ago' },
    { type: 'breakdown-picked', breakdown: 'region' },
    { type: 'breakdown-picked', breakdown: null, periodBounded: true },
  )
  expect(restored.cut.comparison).toBe('year_ago')
  expect(restored.suspendedComparison).toBeNull()
})

test('an unbounded period suspends comparison and a bounded period restores it only when unblocked', () => {
  const unbounded = after(
    { type: 'comparison-picked', comparison: 'previous' },
    {
      type: 'filters-replaced',
      filters: { period: 'all_time' },
      transition: { nextGrain: null, periodBounded: false },
    },
  )
  expect(unbounded.cut.comparison).toBeNull()
  expect(unbounded.suspendedComparison).toBe('previous')

  const stillBlockedByBreakdown = after(
    { type: 'comparison-picked', comparison: 'previous' },
    { type: 'breakdown-picked', breakdown: 'region' },
    {
      type: 'filters-replaced',
      filters: { period: 'all_time' },
      transition: { nextGrain: null, periodBounded: false },
    },
    { type: 'breakdown-picked', breakdown: null, periodBounded: false },
  )
  expect(stillBlockedByBreakdown.cut.comparison).toBeNull()
  expect(stillBlockedByBreakdown.suspendedComparison).toBe('previous')

  const finallyResumed = after(
    { type: 'comparison-picked', comparison: 'previous' },
    { type: 'breakdown-picked', breakdown: 'region' },
    {
      type: 'filters-replaced',
      filters: { period: 'all_time' },
      transition: { nextGrain: null, periodBounded: false },
    },
    { type: 'breakdown-picked', breakdown: null, periodBounded: false },
    {
      type: 'filters-replaced',
      filters: { period: 'last_30_days' },
      transition: { nextGrain: null, periodBounded: true },
    },
  )
  expect(finallyResumed.cut.comparison).toBe('previous')
  expect(finallyResumed.suspendedComparison).toBeNull()
})

test('changing grain auto-adapts rolling windows and clears them on year while preserving cumulative', () => {
  const weekAdapted = after(
    { type: 'calculation-picked', calculation: { kind: 'rolling', window: 28 } },
    {
      type: 'filter-applied',
      filterId: 'grain',
      value: 'week',
      transition: { nextGrain: 'week', periodBounded: null },
    },
  )
  expect(weekAdapted.cut.calculation).toEqual({ kind: 'rolling', window: 4 })

  const yearCleared = after(
    { type: 'calculation-picked', calculation: { kind: 'rolling', window: 7 } },
    {
      type: 'filter-applied',
      filterId: 'grain',
      value: 'year',
      transition: { nextGrain: 'year', periodBounded: null },
    },
  )
  expect(yearCleared.cut.calculation).toBeNull()

  const cumulativeKept = after(
    { type: 'calculation-picked', calculation: { kind: 'cumulative' } },
    {
      type: 'filter-applied',
      filterId: 'grain',
      value: 'year',
      transition: { nextGrain: 'year', periodBounded: null },
    },
  )
  expect(cumulativeKept.cut.calculation).toEqual({ kind: 'cumulative' })
})

test('switching chart type between line, area, bar, and table preserves comparison and calculation', () => {
  const result = after(
    { type: 'comparison-picked', comparison: 'previous' },
    { type: 'calculation-picked', calculation: { kind: 'rolling', window: 7 } },
    { type: 'type-picked', chartType: 'area' },
    { type: 'type-picked', chartType: 'bar' },
    { type: 'type-picked', chartType: 'table' },
  )

  expect(result.cut.type).toBe('table')
  expect(result.cut.comparison).toBe('previous')
  expect(result.cut.calculation).toEqual({ kind: 'rolling', window: 7 })
})

test('ownBreakdown preserves authored breakdown on metric widgets without an explicit breakdowns list', () => {
  expect(
    ownBreakdown({
      id: 'revenue_by_channel',
      title: 'Net revenue by channel',
      type: 'bar',
      metric: 'store_net_revenue',
      breakdown: 'channel',
    }),
  ).toBe('channel')
  expect(
    ownBreakdown({
      id: 'refund_share_by_brand',
      title: 'Refunds as % of sales, top 10 brands',
      type: 'bar',
      metric: 'store_refunds_share_of_sales',
      grain: null,
      breakdown: 'brand',
    }),
  ).toBeNull()
  expect(
    ownBreakdown({
      id: 'raw_bar',
      title: 'Raw bar',
      type: 'bar',
      sql: 'select 1 as x, 2 as y',
      breakdown: 'channel',
    }),
  ).toBeNull()
})
