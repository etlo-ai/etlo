import { parseDay } from '@etlo/calendar'
import { describe, expect, test } from 'bun:test'
import {
  adaptCalculationForGrain,
  readExplore,
  resolveFilterContext,
  ROLLING_WINDOWS,
  settleExplore,
  urlWithExplore,
  urlWithoutExplore,
  widgetFilterRefs,
  type ExploreOffer,
  type ExploreState,
} from '~/features/explore/explore-state'
import type { DashboardFilter } from '~/lib/engine'

const HREF = 'http://localhost/?filters.sales=%7B%22region%22%3A%5B%22US%22%5D%7D'

const CUT: ExploreState = {
  filters: { period: 'last_90_days', grain: 'week' },
  breakdown: 'region',
  narrowings: [
    { column: 'plan', value: 'pro' },
    { column: 'seats', value: 5 },
  ],
  type: 'line',
  point: { x: '2026-03-01 00:00:00', series: 'EMEA' },
  comparison: 'previous',
  calculation: { kind: 'rolling', window: 4 },
}

const WIDGET_BREAKDOWN = 'plan'

const OWN: ExploreState = {
  filters: {},
  breakdown: WIDGET_BREAKDOWN,
  narrowings: [],
  type: undefined,
  point: undefined,
  comparison: null,
  calculation: null,
}

const through = (state: ExploreState) =>
  readExplore(urlWithExplore(HREF, 'sales', 'revenue', state).search, {}, WIDGET_BREAKDOWN)

describe('the explore state in search parameters', () => {
  test('a link opens the same widget with the same cut', () => {
    const url = urlWithExplore(HREF, 'sales', 'revenue', CUT)

    expect(url.searchParams.get('dashboard')).toBe('sales')
    expect(readExplore(url.search, {}, WIDGET_BREAKDOWN)).toEqual({
      widgetId: 'revenue',
      state: CUT,
      dropped: [],
    })
  })

  test("the dashboard's own filter values stay beside the view's", () => {
    const url = urlWithExplore(HREF, 'sales', 'revenue', CUT)

    expect(url.searchParams.get('filters.sales')).toBe('{"region":["US"]}')
  })

  test('without filter values of its own, the view starts from the ones the dashboard had', () => {
    const read = readExplore('?dashboard=sales&widget=revenue', { region: ['US'] }, WIDGET_BREAKDOWN)

    expect(read.state).toEqual({ ...OWN, filters: { region: ['US'] } })
  })

  test('filter values of its own win over the dashboard, an empty set included', () => {
    const read = through(OWN)
    const { search } = urlWithExplore(HREF, 'sales', 'revenue', OWN)

    expect(readExplore(search, { region: ['US'] }, WIDGET_BREAKDOWN)).toEqual(read)
    expect(read.state.filters).toEqual({})
  })

  test('no breakdown is apart from the breakdown the widget has', () => {
    expect(through({ ...OWN, breakdown: null }).state.breakdown).toBeNull()
    expect(through(OWN).state.breakdown).toBe(WIDGET_BREAKDOWN)
  })

  test("a link without a breakdown opens the widget's own, none when the widget has none", () => {
    expect(readExplore('?widget=revenue', {}, WIDGET_BREAKDOWN).state.breakdown).toBe(WIDGET_BREAKDOWN)
    expect(readExplore('?widget=revenue', {}, null).state.breakdown).toBeNull()
  })

  test('a null narrowing is apart from the text "null"', () => {
    const empty = { ...OWN, narrowings: [{ column: 'channel', value: null }] }
    const text = { ...OWN, narrowings: [{ column: 'channel', value: 'null' }] }

    expect(through(empty).state.narrowings).toEqual([{ column: 'channel', value: null }])
    expect(through(text).state.narrowings).toEqual([{ column: 'channel', value: 'null' }])
    expect(urlWithExplore(HREF, 'sales', 'revenue', empty).search).not.toBe(
      urlWithExplore(HREF, 'sales', 'revenue', text).search,
    )
  })

  test('a narrowing with no value is dropped and named', () => {
    const read = readExplore(
      `?widget=revenue&explore.narrowings=${encodeURIComponent('[["channel"],["plan","pro"]]')}`,
      {},
      WIDGET_BREAKDOWN,
    )

    expect(read.state.narrowings).toEqual([{ column: 'plan', value: 'pro' }])
    expect(read.dropped).toEqual(['the narrowing on "channel"'])
  })

  test('a point keeps a null series apart from no series', () => {
    expect(through({ ...OWN, point: { x: 'EMEA', series: null } }).state.point).toEqual({
      x: 'EMEA',
      series: null,
    })
    expect(through({ ...OWN, point: { x: 'EMEA' } }).state.point).toEqual({ x: 'EMEA' })
    expect(through({ ...OWN, point: {} }).state.point).toEqual({})
  })

  test("a link to the rows behind a KPI's comparison value opens them, apart from the number's own", () => {
    expect(through({ ...OWN, point: { comparison: true } }).state.point).toEqual({ comparison: true })
  })

  test('what cannot be read is dropped and named, and the rest of the link holds', () => {
    const read = readExplore(
      '?widget=revenue&explore.filters=%7Bnope&explore.breakdown=region&explore.narrowings=7' +
        '&explore.type=sparkles&explore.point=%5B1%5D',
      { region: ['US'] },
      WIDGET_BREAKDOWN,
    )

    expect(read.widgetId).toBe('revenue')
    expect(read.state).toEqual({ ...OWN, filters: { region: ['US'] } })
    expect(read.dropped).toEqual([
      'the filter values',
      'the breakdown',
      'the narrowings',
      'the chart type "sparkles"',
      'the point',
    ])
  })

  test('leaving the view takes its parameters out and leaves the rest', () => {
    const left = urlWithoutExplore(urlWithExplore(`${HREF}&invite=7`, 'sales', 'revenue', CUT).href)

    expect([...left.searchParams.keys()].sort()).toEqual(['filters.sales', 'invite'])
  })

  test('comparison and calculation encode cleanly into explore.compare and explore.calc and round-trip', () => {
    const cumulativeUrl = urlWithExplore(HREF, 'sales', 'revenue', {
      ...OWN,
      comparison: 'year_ago',
      calculation: { kind: 'cumulative' },
    })
    expect(cumulativeUrl.searchParams.get('explore.compare')).toBe('year_ago')
    expect(cumulativeUrl.searchParams.get('explore.calc')).toBe('cum')
    expect(readExplore(cumulativeUrl.search, {}, WIDGET_BREAKDOWN)).toEqual({
      widgetId: 'revenue',
      state: { ...OWN, comparison: 'year_ago', calculation: { kind: 'cumulative' } },
      dropped: [],
    })

    const rollingUrl = urlWithExplore(HREF, 'sales', 'revenue', {
      ...OWN,
      comparison: null,
      calculation: { kind: 'rolling', window: 7 },
    })
    expect(rollingUrl.searchParams.has('explore.compare')).toBe(false)
    expect(rollingUrl.searchParams.get('explore.calc')).toBe('roll:7')
    expect(readExplore(rollingUrl.search, {}, WIDGET_BREAKDOWN).state.calculation).toEqual({
      kind: 'rolling',
      window: 7,
    })
  })

  test('unreadable comparison and calculation URL values are dropped and named', () => {
    const read = readExplore(
      '?widget=revenue&explore.compare=decade&explore.calc=roll:99',
      {},
      WIDGET_BREAKDOWN,
    )

    expect(read.state.comparison).toBeNull()
    expect(read.state.calculation).toBeNull()
    expect(read.dropped).toEqual(['the comparison "decade"', 'the calculation "roll:99"'])

    const badCalc = readExplore('?widget=revenue&explore.calc=median', {}, WIDGET_BREAKDOWN)
    expect(badCalc.state.calculation).toBeNull()
    expect(badCalc.dropped).toEqual(['the calculation "median"'])
  })
})

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
  { id: 'seats', label: 'Seats', type: 'number' },
  { id: 'deal', label: 'Deal', type: 'text' },
]

const OFFER: ExploreOffer = {
  filters: FILTERS,
  breakdowns: ['plan', 'region'],
  ownBreakdown: WIDGET_BREAKDOWN,
  rowsColumns: ['id', 'created_at', 'Plan', 'region'],
  types: ['bar', 'line', 'area', 'table'],
}

describe('a stale link', () => {
  test('a cut the widget still offers is kept whole', () => {
    expect(settleExplore(CUT, { ...OFFER, rowsColumns: ['plan', 'seats'] })).toEqual({
      state: CUT,
      dropped: [],
    })
  })

  test("a breakdown the widget no longer offers falls back to the widget's own", () => {
    const settled = settleExplore({ ...OWN, breakdown: 'country' }, OFFER)

    expect(settled.state.breakdown).toBe(WIDGET_BREAKDOWN)
    expect(settled.dropped).toEqual(['the breakdown by "country"'])
  })

  test('no breakdown stays no breakdown on a widget that offers some', () => {
    expect(settleExplore({ ...OWN, breakdown: null }, OFFER)).toEqual({
      state: { ...OWN, breakdown: null },
      dropped: [],
    })
  })

  test('a filter the dashboard no longer has, and a value its filter cannot take, are dropped', () => {
    const settled = settleExplore(
      {
        ...OWN,
        filters: { segment: 'smb', grain: 'fortnight', period: 'someday', seats: 'many', region: ['US'] },
      },
      OFFER,
    )

    expect(settled.state.filters).toEqual({ region: ['US'] })
    expect(settled.dropped).toEqual([
      'the filter "segment"',
      'the value of Grain',
      'the value of Period',
      'the value of Seats',
    ])
  })

  test('keeps structured select exclude and (none) filter values during Explore URL settlement', () => {
    const keepExclude = settleExplore({ ...OWN, filters: { region: { exclude: ['Test', null] } } }, OFFER)
    expect(keepExclude.state.filters).toEqual({ region: { exclude: ['Test', null] } })
    expect(keepExclude.dropped).toEqual([])

    const keepNull = settleExplore({ ...OWN, filters: { region: [null] } }, OFFER)
    expect(keepNull.state.filters).toEqual({ region: [null] })
    expect(keepNull.dropped).toEqual([])

    const dropMalformed = settleExplore({ ...OWN, filters: { region: { bogus: ['Test'] } as never } }, OFFER)
    expect(dropMalformed.state.filters).toEqual({})
    expect(dropMalformed.dropped).toEqual(['the value of Region'])
  })

  test('keeps valid text and number operator conditions during Explore URL settlement and drops malformed or inverted ones', () => {
    const kept = settleExplore(
      {
        ...OWN,
        filters: {
          deal: { op: 'contains', value: 'acme' },
          seats: { op: 'between', min: 10, max: 50 },
        },
      },
      OFFER,
    )
    expect(kept.state.filters).toEqual({
      deal: { op: 'contains', value: 'acme' },
      seats: { op: 'between', min: 10, max: 50 },
    })
    expect(kept.dropped).toEqual([])

    const unary = settleExplore(
      { ...OWN, filters: { deal: { op: 'is_empty' }, seats: { op: 'is_not_empty' } } },
      OFFER,
    )
    expect(unary.state.filters).toEqual({ deal: { op: 'is_empty' }, seats: { op: 'is_not_empty' } })
    expect(unary.dropped).toEqual([])

    const dropped = settleExplore(
      {
        ...OWN,
        filters: {
          deal: { op: 'gte', value: 'acme' } as never,
          seats: { op: 'between', min: 100, max: 10 },
        },
      },
      OFFER,
    )
    expect(dropped.state.filters).toEqual({})
    expect(dropped.dropped).toEqual(['the value of Deal', 'the value of Seats'])
  })

  test('a narrowing on a column the widget rows no longer have is dropped', () => {
    const settled = settleExplore(
      {
        ...OWN,
        narrowings: [
          { column: 'plan', value: 'pro' },
          { column: 'country', value: null },
        ],
      },
      OFFER,
    )

    expect(settled.state.narrowings).toEqual([{ column: 'plan', value: 'pro' }])
    expect(settled.dropped).toEqual(['the narrowing on "country"'])
  })

  test('narrowings wait for the widget rows to be known', () => {
    const state = { ...OWN, narrowings: [{ column: 'country', value: 'DE' }] }

    expect(settleExplore(state, { ...OFFER, rowsColumns: undefined })).toEqual({ state, dropped: [] })
  })

  test("a chart type the result cannot draw falls back to the widget's own", () => {
    const settled = settleExplore({ ...OWN, type: 'pie' }, OFFER)

    expect(settled.state.type).toBeUndefined()
    expect(settled.dropped).toEqual(['the chart type "pie"'])
    expect(settleExplore({ ...OWN, type: 'pie' }, { ...OFFER, types: undefined }).dropped).toEqual([])
  })

  test('comparison and calculation incompatible with availability are dropped and named', () => {
    const blockedCompare = settleExplore(
      { ...OWN, comparison: 'previous' },
      {
        ...OFFER,
        comparisonAvailability: { status: 'disabled', reason: 'active_breakdown' },
      },
    )
    expect(blockedCompare.state.comparison).toBeNull()
    expect(blockedCompare.dropped).toEqual(['the comparison'])

    const blockedCumulative = settleExplore(
      { ...OWN, calculation: { kind: 'cumulative' } },
      {
        ...OFFER,
        calculationAvailability: {
          cumulative: { status: 'disabled', reason: 'percent_format' },
          rolling: { status: 'available', windows: [7, 28] },
        },
      },
    )
    expect(blockedCumulative.state.calculation).toBeNull()
    expect(blockedCumulative.dropped).toEqual(['the cumulative calculation'])

    const mismatchedRolling = settleExplore(
      { ...OWN, calculation: { kind: 'rolling', window: 7 } },
      {
        ...OFFER,
        calculationAvailability: {
          cumulative: { status: 'available' },
          rolling: { status: 'available', windows: [3, 12] },
        },
      },
    )
    expect(mismatchedRolling.state.calculation).toBeNull()
    expect(mismatchedRolling.dropped).toEqual(['the rolling average'])

    const ineligibleCalc = settleExplore(
      { ...OWN, calculation: { kind: 'rolling', window: 7 } },
      {
        ...OFFER,
        calculationAvailability: {
          cumulative: { status: 'ineligible' },
          rolling: { status: 'ineligible' },
        },
      },
    )
    expect(ineligibleCalc.state.calculation).toBeNull()
    expect(ineligibleCalc.dropped).toEqual(['the calculation'])
  })
})

describe('rolling window grain adaptation and filter context', () => {
  test('ROLLING_WINDOWS matches the calendar grain presets and adapts on grain changes', () => {
    expect(ROLLING_WINDOWS).toEqual({
      day: [7, 28],
      week: [4],
      month: [3, 12],
      quarter: [4],
      year: [],
    })
    expect(adaptCalculationForGrain({ kind: 'rolling', window: 28 }, 'day')).toEqual({
      kind: 'rolling',
      window: 28,
    })
    expect(adaptCalculationForGrain({ kind: 'rolling', window: 28 }, 'week')).toEqual({
      kind: 'rolling',
      window: 4,
    })
    expect(adaptCalculationForGrain({ kind: 'rolling', window: 7 }, 'month')).toEqual({
      kind: 'rolling',
      window: 3,
    })
    expect(adaptCalculationForGrain({ kind: 'rolling', window: 4 }, 'year')).toBeNull()
    expect(adaptCalculationForGrain({ kind: 'cumulative' }, 'year')).toEqual({ kind: 'cumulative' })
    expect(adaptCalculationForGrain(null, 'day')).toBeNull()
  })

  test('resolveFilterContext derives effective grain and period boundedness from filter state', () => {
    const today = parseDay('2026-12-17')!
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
    ]
    expect(resolveFilterContext(filters, {}, today)).toEqual({
      grain: 'day',
      periodBounded: true,
    })
    expect(resolveFilterContext(filters, { period: 'all_time' }, today)).toEqual({
      grain: 'year',
      periodBounded: false,
    })
    expect(resolveFilterContext(filters, { period: 'last_12_months', grain: 'auto' }, today)).toEqual({
      grain: 'month',
      periodBounded: true,
    })
    expect(resolveFilterContext(filters, { period: 'last_30_days', grain: 'week' }, today)).toEqual({
      grain: 'week',
      periodBounded: true,
    })
    expect(resolveFilterContext(filters, { period: '2026-01-01..' }, today)).toEqual({
      grain: 'year',
      periodBounded: false,
    })
  })

  test('resolveFilterContext and widgetFilterRefs target the widget referenced grain and date filter on multi-filter dashboards (SP4)', () => {
    const today = parseDay('2026-12-17')!
    const filters: DashboardFilter[] = [
      { id: 'ship_date', label: 'Ship date', type: 'date_range', default: 'all_time' },
      { id: 'order_date', label: 'Order date', type: 'date_range', default: 'last_30_days' },
      { id: 'ship_grain', label: 'Ship grain', type: 'grain', default: 'year', follows: 'ship_date' },
      { id: 'order_grain', label: 'Order grain', type: 'grain', default: 'auto', follows: 'order_date' },
    ]
    const orderWidget = {
      id: 'orders',
      title: 'Orders',
      type: 'line' as const,
      sql: 'select {{order_grain: created_at}} as bucket, count(*) as n from orders where {{order_date: created_at}} group by 1',
      x: 'bucket',
      y: 'n',
    }
    const refs = widgetFilterRefs(orderWidget, filters)
    expect(refs).toEqual({ grainFilterId: 'order_grain', periodFilterId: 'order_date' })

    expect(
      resolveFilterContext(
        filters,
        { ship_date: 'all_time', order_date: 'last_30_days', ship_grain: 'year', order_grain: 'auto' },
        today,
        refs,
      ),
    ).toEqual({
      grain: 'day',
      periodBounded: true,
    })

    expect(
      resolveFilterContext(
        filters,
        { ship_date: 'last_7_days', order_date: 'all_time', ship_grain: 'day', order_grain: 'week' },
        today,
        refs,
      ),
    ).toEqual({
      grain: 'week',
      periodBounded: false,
    })

    const unfollowedGrainFilters: DashboardFilter[] = [
      { id: 'first_date', label: 'First date', type: 'date_range', default: 'last_7_days' },
      { id: 'second_date', label: 'Second date', type: 'date_range', default: 'last_90_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto' },
    ]
    expect(
      resolveFilterContext(
        unfollowedGrainFilters,
        { first_date: 'last_7_days', second_date: 'last_90_days', grain: 'auto' },
        today,
        { grainFilterId: 'grain', periodFilterId: 'second_date' },
      ),
    ).toEqual({
      grain: 'day',
      periodBounded: true,
    })

    expect(widgetFilterRefs({ ...orderWidget, ignoresFilters: ['order_date'] }, filters)).toEqual({
      grainFilterId: 'order_grain',
      periodFilterId: null,
      ignoresFilters: ['order_date'],
    })
    expect(widgetFilterRefs({ ...orderWidget, ignoresFilters: ['order_grain'] }, filters)).toEqual({
      grainFilterId: null,
      periodFilterId: 'order_date',
      ignoresFilters: ['order_grain'],
    })
    expect(widgetFilterRefs({ ...orderWidget, ignoresFilters: true }, filters)).toEqual({
      grainFilterId: null,
      periodFilterId: null,
      ignoresFilters: true,
    })

    const ignoredDateRefs = widgetFilterRefs({ ...orderWidget, ignoresFilters: ['order_date'] }, filters)
    expect(
      resolveFilterContext(filters, { order_date: 'all_time', order_grain: 'auto' }, today, ignoredDateRefs),
    ).toEqual({
      grain: 'day',
      periodBounded: null,
    })
    expect(
      resolveFilterContext(filters, { order_date: 'all_time', order_grain: 'week' }, today, ignoredDateRefs),
    ).toEqual({
      grain: 'week',
      periodBounded: null,
    })
    const grainOnly = {
      ...orderWidget,
      sql: 'select {{order_grain: created_at}} as d, count(*) as v from orders group by 1',
    }
    expect(
      resolveFilterContext(
        filters,
        { order_date: 'all_time', order_grain: 'auto' },
        today,
        widgetFilterRefs(grainOnly, filters),
      ),
    ).toEqual({ grain: 'year', periodBounded: null })
    const multiDate = {
      ...orderWidget,
      ignoresFilters: ['order_date'],
      sql: 'select {{order_grain: created_at}} as d, count(*) as v from orders where {{ship_date: shipped_at}} group by 1',
    }
    expect(
      resolveFilterContext(
        filters,
        { order_date: 'all_time', ship_date: 'last_90_days', order_grain: 'auto' },
        today,
        widgetFilterRefs(multiDate, filters),
      ),
    ).toEqual({ grain: 'day', periodBounded: true })
  })
})
