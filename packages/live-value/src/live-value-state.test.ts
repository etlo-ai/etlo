import { describe, expect, test } from 'bun:test'
import { liveValueState, readLiveValue, type LiveValueRun, type LiveValueWidget } from './index'

type Row = Record<string, unknown>

const revenue: LiveValueWidget = { id: 'revenue', title: 'Revenue', type: 'kpi', format: 'currency' }
const share: LiveValueWidget = { id: 'share', title: 'Share', type: 'kpi', format: 'percent' }
const byRegion: LiveValueWidget = { id: 'by_region', title: 'By region', type: 'table' }

function ran(id: string, rows: Row[], columns = Object.keys(rows[0] ?? {})): LiveValueRun {
  return { id, error: null, result: { columns: columns.map((name) => ({ name })), rows }, comparison: null }
}

const compared = (run: LiveValueRun, from: string | null): LiveValueRun => ({
  ...run,
  comparison: { from, to: from === null ? null : '2026-10-01' },
})

const failed: LiveValueRun = { id: 'revenue', error: 'Binder Error', result: null, comparison: null }

const regions = ran('by_region', [{ region: 'EMEA', 'Total Revenue': 5 }])

function stateOf(source: string, results: LiveValueRun[], widgets = [revenue, byRegion, share]) {
  const filters = [{ id: 'period', type: 'date_range' }]
  return liveValueState(readLiveValue(source), { widgets, results, filters })
}

function brokenBy(source: string, results: LiveValueRun[], widgets?: LiveValueWidget[]) {
  const state = stateOf(source, results, widgets)
  return state.state === 'broken' ? state : null
}

function reasonOf(source: string, results: LiveValueRun[]) {
  const state = stateOf(source, results)
  return state.state === 'no-value' ? state.reason : state.state
}

describe('a reference that does not hold is broken', () => {
  test('a widget the dashboard lacks, naming the widgets it has', () => {
    expect(brokenBy('{{nope.value}}', [])).toEqual({
      state: 'broken',
      missing: 'No widget "nope" on this dashboard; its widgets are revenue, by_region and share',
      validNames: ['revenue', 'by_region', 'share'],
    })
    expect(brokenBy('{{nope.value}}', [], [])?.missing).toEndWith('it has no widgets yet')
  })

  test('a column the result lacks, whether or not it returned rows', () => {
    const missing = 'Revenue has no column "total"; its columns are value and previous'
    expect(brokenBy('{{revenue.total}}', [ran('revenue', [{ value: 1, previous: 2 }])])?.missing).toBe(
      missing,
    )
    expect(brokenBy('{{revenue.total}}', [ran('revenue', [], ['value', 'previous'])])?.missing).toBe(missing)
    expect(brokenBy('{{revenue.change}}', [ran('revenue', [], ['value'])])?.missing).toBe(
      'Revenue has no change: a change needs the columns value and previous, and its columns are value',
    )
  })

  test('a malformed reference, even when the widget it names failed or has not run', () => {
    expect(stateOf('{{revenue.sum(x)}}', [failed]).state).toBe('broken')
    expect(stateOf('{{revenue.sum(x)}}', []).state).toBe('broken')
    expect(stateOf('{{a.b: middle}}', []).state).toBe('broken')
  })

  test('a mistyped row, or a row on a comparison, names the widgets when its widget is unknown', () => {
    const widgets = ['revenue', 'by_region', 'share']
    for (const source of ['{{nope.value: firts}}', '{{nope.comparison: first}}']) {
      expect(brokenBy(source, [])).toMatchObject({
        missing: expect.stringMatching(/^No widget "nope"/),
        validNames: widgets,
      })
    }
    expect(brokenBy('{{revenue.value: firts}}', [])?.missing).toStartWith('": firts" isn\'t a row')
    expect(brokenBy('{{revenue.comparison: first}}', [])?.missing).toStartWith('A comparison has no rows')
  })

  test("a column that isn't a plain identifier names the columns that can be read", () => {
    expect(brokenBy('{{by_region."Total Revenue"}}', [regions])).toMatchObject({
      missing: expect.stringMatching(
        /alias the column.*; the columns of By region a live value can read are region$/,
      ),
      validNames: ['region'],
    })
  })

  test('a change whose value and previous are not both numbers, and says to cast them', () => {
    expect(
      brokenBy('{{revenue.change}}', [ran('revenue', [{ value: 'high', previous: 3 }])])?.missing,
    ).toEndWith('cast both to a number in its query (… ::double as value)')
  })

  test("a comparison on a widget that compares nothing, naming the dashboard's date filter and the widgets that do", () => {
    const results = [
      ran('by_region', [{ region: 'EMEA' }]),
      compared(ran('revenue', [{ value: 1 }]), '2026-09-01'),
    ]
    expect(brokenBy('{{by_region.comparison}}', results)).toEqual({
      state: 'broken',
      missing:
        "By region's query compares with no period; write {{period.previous: <date column>}} or {{period.year_ago: <date column>}} in it, or read a widget that compares: revenue",
      validNames: ['revenue'],
    })
  })

  test('a filter the dashboard lacks, naming its filters, and a widget id written as a filter', () => {
    expect(brokenBy('{{region}}', [])?.missing).toBe(
      'No filter "region" on this dashboard; its only filter is period',
    )
    expect(brokenBy('{{revenue}}', [])?.missing).toEndWith(
      '; revenue is a widget, so name one of its columns: {{revenue.value}}',
    )
  })
})

describe('a reference that holds with nothing to print has no value, and says why', () => {
  test('the query failed, or has not run', () => {
    expect(stateOf('{{revenue.value}}', [failed])).toMatchObject({
      reason: 'query-failed',
      error: 'Binder Error',
    })
    expect(reasonOf('{{revenue.value}}', [])).toBe('not-run')
  })

  test('no rows, or an empty cell', () => {
    expect(reasonOf('{{revenue.value}}', [ran('revenue', [], ['value'])])).toBe('no-rows')
    expect(reasonOf('{{revenue.value}}', [ran('revenue', [{ value: '' }])])).toBe('empty')
    expect(reasonOf('{{revenue.change}}', [ran('revenue', [{ value: 1, previous: null }])])).toBe('empty')
  })

  test('a change under all time, or against an earlier value of zero', () => {
    const allTime = compared(ran('revenue', [{ value: 1, previous: null }]), null)
    expect(stateOf('{{revenue.change}}', [allTime])).toMatchObject({ reason: 'all-time', of: 'change' })
    expect(stateOf('{{revenue.comparison}}', [allTime])).toMatchObject({
      reason: 'all-time',
      of: 'comparison',
    })
    expect(reasonOf('{{revenue.change}}', [ran('revenue', [{ value: 1, previous: 0 }])])).toBe('earlier-zero')
  })

  test("a table's value changes in points only where the table prints it as a percent", () => {
    const table = (y?: string): LiveValueWidget => ({
      id: 't',
      title: 'T',
      type: 'table',
      format: 'percent',
      y,
    })
    const rows = [ran('t', [{ value: 0.12, previous: 0 }])]
    expect(stateOf('{{t.change}}', rows, [table()])).toMatchObject({ reason: 'earlier-zero' })
    expect(stateOf('{{t.change}}', rows, [table('value')])).toMatchObject({ state: 'change' })
  })
})

describe('a reference that holds', () => {
  test('a percent changes in points, so an earlier value of zero still has a change', () => {
    expect(stateOf('{{share.change}}', [ran('share', [{ value: 0.2, previous: 0 }])])).toMatchObject({
      state: 'change',
      value: 0.2,
      previous: 0,
    })
  })

  test('reads the row it names', () => {
    const months = ran('revenue', [{ value: 1 }, { value: 2 }])
    expect(stateOf('{{revenue.value: first}}', [months])).toMatchObject({ state: 'cell', value: 1 })
    expect(stateOf('{{revenue.value}}', [months])).toMatchObject({ state: 'cell', value: 2 })
  })

  test('a result column named change or comparison wins over the derived one', () => {
    const own = ran('revenue', [{ value: 1, previous: 2, change: 'up', comparison: 'last week' }])
    expect(stateOf('{{revenue.change}}', [own])).toMatchObject({
      state: 'cell',
      column: 'change',
      value: 'up',
    })
    expect(stateOf('{{revenue.comparison}}', [own])).toMatchObject({ state: 'cell', value: 'last week' })
    expect(stateOf('{{by_region.change}}', [ran('by_region', [{ change: 0.1 }])])).toMatchObject({
      state: 'cell',
    })
  })

  test('a filter the dashboard has', () => {
    expect(stateOf('{{period}}', [])).toEqual({
      state: 'filter',
      filter: { id: 'period', type: 'date_range' },
    })
  })

  test('all-time metric KPI without a previous column resolves change and comparison to no-value all-time', () => {
    const allTimeMetricKpi = {
      ...ran('revenue', [{ value: 1200 }]),
      comparison: { kind: 'previous' as const, from: null, to: null },
    }
    expect(stateOf('{{revenue.change}}', [allTimeMetricKpi])).toMatchObject({
      state: 'no-value',
      reason: 'all-time',
      of: 'change',
    })
    expect(stateOf('{{revenue.comparison}}', [allTimeMetricKpi])).toMatchObject({
      state: 'no-value',
      reason: 'all-time',
      of: 'comparison',
    })
  })
})
