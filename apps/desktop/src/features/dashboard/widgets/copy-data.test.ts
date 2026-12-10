import { parseDay, type Day } from '@etlo/calendar'
import { describe, expect, test } from 'bun:test'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import { exploreDataText, widgetDataText } from './copy-data'

const day = (text: string): Day => parseDay(text)!

type Result = NonNullable<WidgetData['result']>

function result(columns: Result['columns'], rows: Result['rows']): Result {
  return { columns, rows }
}

const widget: WidgetDef = {
  id: 'stories_by_day',
  title: 'Stories per day',
  type: 'bar',
  sql: '',
  columns: { day: { label: 'Day' }, num_comments: { label: 'Comments' } },
}

describe('widgetDataText', () => {
  test('a header of labels, the column name where none is set, then tab-separated rows', () => {
    const text = widgetDataText(
      widget,
      result(
        [
          { name: 'day', type: 'DATE', kind: 'date' },
          { name: 'points', type: 'BIGINT', kind: 'number' },
          { name: 'num_comments', type: 'BIGINT', kind: 'number' },
        ],
        [
          { day: '2026-10-01', points: 1234, num_comments: 56 },
          { day: '2026-10-02', points: 7, num_comments: 0 },
        ],
      ),
    )
    expect(text).toBe('Day\tpoints\tComments\n2026-10-01\t1234\t56\n2026-10-02\t7\t0')
  })

  test('numbers stay raw, dates stay as the result holds them, null is empty', () => {
    const text = widgetDataText(
      { ...widget, columns: undefined, format: 'currency' },
      result(
        [
          { name: 'created_at', type: 'TIMESTAMP', kind: 'timestamp' },
          { name: 'amount', type: 'DOUBLE', kind: 'number' },
          { name: 'share', type: 'DOUBLE', kind: 'number' },
          { name: 'domain', type: 'VARCHAR', kind: 'string' },
        ],
        [{ created_at: '2026-10-22 09:32:55', amount: 1234567.891, share: 0.0042, domain: null }],
      ),
    )
    expect(text).toBe('created_at\tamount\tshare\tdomain\n2026-10-22 09:32:55\t1234567.891\t0.0042\t')
  })

  test('a value with a tab, newline or quote is quoted the way spreadsheets expect', () => {
    const text = widgetDataText(
      { ...widget, columns: undefined },
      result(
        [
          { name: 'title', type: 'VARCHAR', kind: 'string' },
          { name: 'points', type: 'BIGINT', kind: 'number' },
        ],
        [
          { title: 'Show HN:\ta thing', points: 1 },
          { title: 'Line one\nline two', points: 2 },
          { title: 'Say "hi"', points: 3 },
          { title: 'Plain', points: 4 },
        ],
      ),
    )
    expect(text).toBe(
      [
        'title\tpoints',
        '"Show HN:\ta thing"\t1',
        '"Line one\nline two"\t2',
        '"Say ""hi"""\t3',
        'Plain\t4',
      ].join('\n'),
    )
  })

  test("a KPI's single row copies like any other", () => {
    const kpi: WidgetDef = { id: 'stories', title: 'Stories', type: 'kpi', sql: '' }
    const text = widgetDataText(
      kpi,
      result(
        [
          { name: 'value', type: 'BIGINT', kind: 'number' },
          { name: 'previous', type: 'BIGINT', kind: 'number' },
        ],
        [{ value: 812, previous: 790 }],
      ),
    )
    expect(text).toBe('value\tprevious\n812\t790')
  })

  test('booleans and nested values are written as text', () => {
    const text = widgetDataText(
      { ...widget, columns: undefined },
      result(
        [
          { name: 'won', type: 'BOOLEAN', kind: 'boolean' },
          { name: 'tags', type: 'VARCHAR[]', kind: 'other' },
        ],
        [{ won: true, tags: ['a', 'b'] }],
      ),
    )
    expect(text).toBe('won\ttags\ntrue\t"[""a"",""b""]"')
  })

  test('an empty result is the header alone', () => {
    const text = widgetDataText(
      { ...widget, columns: undefined },
      result([{ name: 'day', type: 'DATE', kind: 'date' }], []),
    )
    expect(text).toBe('day')
  })
})

describe('exploreDataText', () => {
  const timeWidget: WidgetDef = {
    id: 'daily_rev',
    title: 'Daily revenue',
    type: 'line',
    sql: '',
    x: 'day',
    y: 'revenue',
    columns: { day: { label: 'Day' }, revenue: { label: 'Revenue' } },
  }

  const dailyResult = result(
    [
      { name: 'day', type: 'DATE', kind: 'date' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    ],
    [
      { day: '2026-03-01', revenue: 120 },
      { day: '2026-03-02', revenue: 150 },
    ],
  )

  test('falls back to widgetDataText when neither Comparison nor Rolling raw series is active', () => {
    const plain = exploreDataText(timeWidget, {
      widget: { result: dailyResult },
      comparisonData: null,
      calculation: null,
      rawSeries: null,
    })
    const cumulativeOnly = exploreDataText(timeWidget, {
      widget: {
        result: result(dailyResult.columns, [
          { day: '2026-03-01', revenue: 120 },
          { day: '2026-03-02', revenue: 270 },
        ]),
      },
      comparisonData: null,
      calculation: { kind: 'cumulative' },
      rawSeries: null,
    })

    expect(plain).toBe('Day\tRevenue\n2026-03-01\t120\n2026-03-02\t150')
    expect(cumulativeOnly).toBe('Day\tRevenue\n2026-03-01\t120\n2026-03-02\t270')
  })

  test('copies comparison columns with prior bucket, comparison value, delta, and delta %', () => {
    const text = exploreDataText(timeWidget, {
      widget: { result: dailyResult },
      comparisonData: {
        kind: 'previous',
        period: { first: day('2026-02-01'), last: day('2026-02-02') },
        fullPeriod: null,
        paceTarget: null,
        points: [
          {
            bucket: day('2026-03-01'),
            comparisonBucket: day('2026-02-01'),
            comparisonValue: 100,
            delta: 20,
            deltaPercent: 0.2,
            paceTail: false,
          },
          {
            bucket: day('2026-03-02'),
            comparisonBucket: day('2026-02-02'),
            comparisonValue: 150,
            delta: 0,
            deltaPercent: 0,
            paceTail: false,
          },
        ],
      },
      calculation: null,
      rawSeries: null,
    })

    expect(text).toBe(
      [
        'Day\tRevenue\tPrior bucket\tPrevious period\tDelta\tDelta %',
        '2026-03-01\t120\t2026-02-01\t100\t20\t0.2',
        '2026-03-02\t150\t2026-02-02\t150\t0\t0',
      ].join('\n'),
    )
  })

  test('copies cumulative pace-tail rows with empty current/delta cells and populated prior pace', () => {
    const text = exploreDataText(timeWidget, {
      widget: {
        result: result(dailyResult.columns, [
          { day: '2026-03-15', revenue: 320 },
          { day: '2026-03-28', revenue: null },
        ]),
      },
      comparisonData: {
        kind: 'year_ago',
        period: { first: day('2025-03-01'), last: day('2025-03-15') },
        fullPeriod: { first: day('2025-03-01'), last: day('2025-03-31') },
        paceTarget: 480,
        points: [
          {
            bucket: day('2026-03-15'),
            comparisonBucket: day('2025-03-15'),
            comparisonValue: 300,
            delta: 20,
            deltaPercent: 20 / 300,
            paceTail: false,
          },
          {
            bucket: day('2026-03-28'),
            comparisonBucket: day('2025-03-28'),
            comparisonValue: 480,
            delta: null,
            deltaPercent: null,
            paceTail: true,
          },
        ],
      },
      calculation: { kind: 'cumulative' },
      rawSeries: null,
    })

    expect(text).toBe(
      [
        'Day\tRevenue\tPrior bucket\tLast year\tDelta\tDelta %',
        `2026-03-15\t320\t2025-03-15\t300\t20\t${20 / 300}`,
        '2026-03-28\t\t2025-03-28\t480\t\t',
      ].join('\n'),
    )
  })

  test('copies the Raw column beside smoothed values for Rolling average, with or without Comparison', () => {
    const rollingOnly = exploreDataText(timeWidget, {
      widget: { result: dailyResult },
      comparisonData: null,
      calculation: { kind: 'rolling', window: 7 },
      rawSeries: [
        { bucket: day('2026-03-01'), value: 110 },
        { bucket: day('2026-03-02'), value: null },
      ],
    })
    const rollingCompared = exploreDataText(timeWidget, {
      widget: { result: dailyResult },
      comparisonData: {
        kind: 'previous',
        period: { first: day('2026-02-01'), last: day('2026-02-02') },
        fullPeriod: null,
        paceTarget: null,
        points: [
          {
            bucket: day('2026-03-01'),
            comparisonBucket: day('2026-02-01'),
            comparisonValue: 100,
            delta: 20,
            deltaPercent: 0.2,
            paceTail: false,
          },
          {
            bucket: day('2026-03-02'),
            comparisonBucket: day('2026-02-02'),
            comparisonValue: 140,
            delta: 10,
            deltaPercent: 10 / 140,
            paceTail: false,
          },
        ],
      },
      calculation: { kind: 'rolling', window: 7 },
      rawSeries: [
        { bucket: day('2026-03-01'), value: 110 },
        { bucket: day('2026-03-02'), value: 180 },
      ],
    })

    expect(rollingOnly).toBe('Day\tRevenue\tRaw\n2026-03-01\t120\t110\n2026-03-02\t150\t')
    expect(rollingCompared).toBe(
      [
        'Day\tRevenue\tRaw\tPrior bucket\tPrevious period\tDelta\tDelta %',
        '2026-03-01\t120\t110\t2026-02-01\t100\t20\t0.2',
        `2026-03-02\t150\t180\t2026-02-02\t140\t10\t${10 / 140}`,
      ].join('\n'),
    )
  })

  test('omits Delta % on percent-formatted metrics to match ResultTable and tooltips (SP3)', () => {
    const rateWidget: WidgetDef = {
      id: 'rate',
      title: 'Conversion',
      type: 'line',
      sql: 'select day, rate from sales',
      x: 'day',
      y: 'rate',
      format: 'percent',
    }
    const text = exploreDataText(rateWidget, {
      widget: {
        result: {
          columns: [
            { name: 'day', type: 'DATE', kind: 'date' },
            { name: 'rate', type: 'DOUBLE', kind: 'number' },
          ],
          rows: [{ day: '2026-03-01', rate: 0.42 }],
        },
      },
      comparisonData: {
        kind: 'previous',
        period: { first: day('2026-02-01'), last: day('2026-02-01') },
        fullPeriod: null,
        paceTarget: null,
        points: [
          {
            bucket: day('2026-03-01'),
            comparisonBucket: day('2026-02-01'),
            comparisonValue: 0.35,
            delta: 0.07,
            deltaPercent: 0.2,
            paceTail: false,
          },
        ],
      },
      calculation: null,
      rawSeries: null,
    })

    expect(text).toBe(
      ['day\trate\tPrior bucket\tPrevious period\tDelta', '2026-03-01\t0.42\t2026-02-01\t0.35\t0.07'].join(
        '\n',
      ),
    )
  })

  test('picks the numeric metric column when y is omitted and a string column precedes it', () => {
    const inferredWidget: WidgetDef = {
      id: 'inferred',
      title: 'Revenue',
      type: 'line',
      sql: 'select day, label, revenue from sales',
      format: 'currency',
    }
    const text = exploreDataText(inferredWidget, {
      widget: {
        result: {
          columns: [
            { name: 'day', type: 'DATE', kind: 'date' },
            { name: 'label', type: 'VARCHAR', kind: 'string' },
            { name: 'revenue', type: 'DOUBLE', kind: 'number' },
          ],
          rows: [{ day: '2026-03-01', label: 'note', revenue: 120 }],
        },
      },
      comparisonData: {
        kind: 'previous',
        period: { first: day('2026-02-01'), last: day('2026-02-01') },
        fullPeriod: null,
        paceTarget: null,
        points: [
          {
            bucket: day('2026-03-01'),
            comparisonBucket: day('2026-02-01'),
            comparisonValue: 100,
            delta: 20,
            deltaPercent: 0.2,
            paceTail: false,
          },
        ],
      },
      calculation: null,
      rawSeries: null,
    })

    expect(text).toBe(
      [
        'day\trevenue\tPrior bucket\tPrevious period\tDelta\tDelta %',
        '2026-03-01\t120\t2026-02-01\t100\t20\t0.2',
      ].join('\n'),
    )
  })
})
