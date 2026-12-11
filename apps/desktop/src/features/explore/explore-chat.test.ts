import { parseDay, type Day } from '@etlo/calendar'
import { expect, test } from 'bun:test'
import { askedFromExplore, sentFromExplore, type ExploreShown } from '~/features/explore/explore-chat'
import { createExploreChatStore } from '~/features/explore/explore-chat-store'

const day = (text: string): Day => parseDay(text)!

const MARCH = '2026-03-02 00:00:00'

const WIDGET: ExploreShown['widget'] = {
  id: 'won_by_month',
  title: 'Won by month',
  type: 'line',
  sql: 'select 1',
  x: 'bucket',
  y: 'won',
  series: 'split',
  breakdowns: [{ column: 'owner' }, { column: 'country' }],
  breakdown: 'owner',
}

function column(name: string) {
  return { name, type: 'VARCHAR', kind: 'string' as const }
}

const ANSWERED: NonNullable<ExploreShown['data']> = {
  breakdown: 'country',
  comparison: null,
  calculation: null,
  comparisonData: null,
  widget: {
    grain: 'week',
    result: {
      columns: ['bucket', 'split', 'won'].map(column),
      rows: [
        { bucket: MARCH, split: 'Germany', won: 41200 },
        { bucket: MARCH, split: 'France', won: 9000 },
      ],
    },
  },
}

const SHOWN: ExploreShown = {
  widget: WIDGET,
  cut: {
    widgetId: 'won_by_month',
    filters: { period: 'last_12_months', grain: 'auto' },
    breakdown: 'country',
    narrowings: [{ column: 'stage', value: null }],
  },
  point: { x: MARCH, series: 'Germany' },
  data: ANSWERED,
  currency: undefined,
}

test('a message from the explore view carries the widget, its cut as drawn and the open point with its value', () => {
  expect(sentFromExplore(SHOWN)).toEqual({
    widgetId: 'won_by_month',
    filters: { period: 'last_12_months', grain: 'auto' },
    grain: 'week',
    breakdown: 'country',
    narrowings: [{ column: 'stage', value: null }],
    chartType: 'line',
    point: { x: MARCH, series: 'Germany', value: 41200 },
  })
})

test('no breakdown in effect is sent as none, and no open point as no point', () => {
  const total = { ...SHOWN, cut: { ...SHOWN.cut, breakdown: null }, point: undefined }
  const sent = sentFromExplore({ ...total, data: { ...ANSWERED, breakdown: null } })

  expect(sent.breakdown).toBeNull()
  expect('point' in sent).toBe(false)
})

test("before the widget has answered, the cut is what was asked for: no grain, and the widget's own breakdown", () => {
  const { widgetId, filters } = SHOWN.cut
  const waiting = { ...SHOWN, cut: { widgetId, filters, narrowings: [] }, data: undefined }

  expect(sentFromExplore(waiting)).toEqual({
    widgetId: 'won_by_month',
    filters: { period: 'last_12_months', grain: 'auto' },
    narrowings: [],
    chartType: 'line',
    point: { x: MARCH, series: 'Germany' },
  })
})

test('the chat reads what the explore view shows while it is open, and nothing after it closes', () => {
  const store = createExploreChatStore()
  expect(store.getSnapshot()).toBeNull()

  let current = { dashboardId: 'pipeline', view: sentFromExplore(SHOWN) }
  const detachFirst = store.attach(() => current)
  expect(store.getSnapshot()?.dashboardId).toBe('pipeline')
  expect(store.getSnapshot()?.view.breakdown).toBe('country')

  current = {
    dashboardId: 'pipeline',
    view: sentFromExplore({ ...SHOWN, data: { ...ANSWERED, breakdown: null } }),
  }
  expect(store.getSnapshot()?.view.breakdown).toBeNull()

  const detachSecond = store.attach(() => ({ dashboardId: 'sales', view: sentFromExplore(SHOWN) }))
  detachFirst()
  expect(store.getSnapshot()?.dashboardId).toBe('sales')
  expect(store.getSnapshot()?.view.breakdown).toBe('country')

  detachSecond()
  expect(store.getSnapshot()).toBeNull()
})

test('a question asked about a point is sent with that point, whatever point is open', () => {
  const view = sentFromExplore(SHOWN)
  const asked = { x: MARCH, series: 'France', value: 9000 }

  expect(askedFromExplore(view, asked)).toEqual({ ...view, point: asked })
  expect(askedFromExplore(view, undefined)).toEqual(view)
  expect(askedFromExplore(null, asked)).toBeUndefined()
})

test('carries active comparison, calculation, paceTarget, and paired comparison point figures', () => {
  const singleSeriesWidget: ExploreShown['widget'] = {
    id: 'daily_rev',
    title: 'Daily revenue',
    type: 'line',
    sql: 'select 1',
    x: 'bucket',
    y: 'revenue',
  }
  const shown: ExploreShown = {
    widget: singleSeriesWidget,
    cut: {
      widgetId: 'daily_rev',
      filters: { period: 'this_month', grain: 'day' },
      breakdown: null,
      narrowings: [],
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    },
    point: { x: '2026-03-15' },
    data: {
      breakdown: null,
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      comparisonData: {
        kind: 'previous',
        period: { first: day('2026-02-01'), last: day('2026-02-15') },
        fullPeriod: { first: day('2026-02-01'), last: day('2026-02-28') },
        paceTarget: 480000,
        points: [
          {
            bucket: day('2026-03-15'),
            comparisonBucket: day('2026-02-15'),
            comparisonValue: 290000,
            delta: 30000,
            deltaPercent: 30000 / 290000,
            paceTail: false,
          },
        ],
      },
      widget: {
        grain: 'day',
        result: {
          columns: ['bucket', 'revenue'].map(column),
          rows: [{ bucket: '2026-03-15', revenue: 320000 }],
        },
      },
    },
    currency: 'USD',
  }

  expect(sentFromExplore(shown)).toEqual({
    widgetId: 'daily_rev',
    filters: { period: 'this_month', grain: 'day' },
    grain: 'day',
    breakdown: null,
    narrowings: [],
    chartType: 'line',
    comparison: 'previous',
    calculation: { kind: 'cumulative' },
    paceTarget: 480000,
    point: {
      x: '2026-03-15',
      value: 320000,
      comparisonValue: 290000,
      comparisonBucket: '2026-02-15',
    },
  })
})

test('carries requested comparison and rolling calculation before the widget answers, and omits null paceTarget', () => {
  const waiting: ExploreShown = {
    ...SHOWN,
    cut: {
      widgetId: 'won_by_month',
      filters: { period: 'last_30_days', grain: 'day' },
      breakdown: null,
      narrowings: [],
      comparison: 'year_ago',
      calculation: { kind: 'rolling', window: 7 },
    },
    point: undefined,
    data: undefined,
  }

  expect(sentFromExplore(waiting)).toEqual({
    widgetId: 'won_by_month',
    filters: { period: 'last_30_days', grain: 'day' },
    breakdown: null,
    narrowings: [],
    chartType: 'line',
    comparison: 'year_ago',
    calculation: { kind: 'rolling', window: 7 },
  })
})
