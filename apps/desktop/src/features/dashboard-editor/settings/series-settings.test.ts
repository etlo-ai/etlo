import { describe, expect, test } from 'bun:test'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import type { WidgetDef } from '~/lib/engine'
import { seriesEntries, withColumnLabel, withSeriesCombo, withSeriesDashed } from './series-settings'

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'bar',
  sql: '',
  ...overrides,
})

const result = (
  columns: { name: string; kind?: 'number' | 'string' }[],
  rows: Record<string, unknown>[] = [],
): Result => ({
  columns: columns.map((column) => ({
    name: column.name,
    type: column.kind === 'string' ? 'VARCHAR' : 'DOUBLE',
    kind: column.kind ?? 'number',
  })),
  rows,
})

describe('seriesEntries', () => {
  test('offers combo controls on multi-y bar and line charts, not on area or single-y', () => {
    const multiBar = widget({ type: 'bar', x: 'month', y: ['revenue', 'win_rate'] })
    expect(seriesEntries(multiBar, undefined)).toEqual([
      {
        key: 'revenue',
        label: '',
        placeholder: 'Revenue',
        combo: { mark: 'bar', axis: 'left' },
        dashed: null,
      },
      {
        key: 'win_rate',
        label: '',
        placeholder: 'Win rate',
        combo: { mark: 'bar', axis: 'left' },
        dashed: null,
      },
    ])

    const multiArea = widget({ type: 'area', x: 'month', y: ['revenue', 'cost'] })
    expect(seriesEntries(multiArea, undefined)).toEqual([
      { key: 'revenue', label: '', placeholder: 'Revenue', combo: null, dashed: false },
      { key: 'cost', label: '', placeholder: 'Cost', combo: null, dashed: false },
    ])

    const singleBar = widget({ type: 'bar', x: 'month', y: 'revenue' })
    expect(seriesEntries(singleBar, undefined)).toEqual([
      { key: 'revenue', label: '', placeholder: 'Revenue', combo: null, dashed: null },
    ])
  })

  test('reads distinct series values when split by series', () => {
    const grouped = widget({
      type: 'line',
      x: 'month',
      y: 'revenue',
      series: 'stage',
      columns: { won: { label: 'Closed won' } },
    })
    const res = result(
      [
        { name: 'month', kind: 'string' },
        { name: 'stage', kind: 'string' },
        { name: 'revenue', kind: 'number' },
      ],
      [
        { month: '2026-01', stage: 'won', revenue: 10 },
        { month: '2026-01', stage: 'lost', revenue: 5 },
      ],
    )
    expect(seriesEntries(grouped, res)).toEqual([
      { key: 'won', label: 'Closed won', placeholder: 'won', combo: null, dashed: false },
      { key: 'lost', label: '', placeholder: 'lost', combo: null, dashed: false },
    ])
  })

  test('a scatter renames its x axis, y axis and bubble size, each by its column', () => {
    const scatter = widget({
      type: 'scatter',
      x: 'days_to_close',
      y: 'amount',
      columns: { amount: { label: 'Deal size' } },
    })
    expect(seriesEntries(scatter, undefined)).toEqual([
      { key: 'days_to_close', label: '', placeholder: 'Days to close', combo: null, dashed: null },
      { key: 'amount', label: 'Deal size', placeholder: 'Amount', combo: null, dashed: null },
    ])
    expect(seriesEntries({ ...scatter, size: 'seats' }, undefined).map((entry) => entry.key)).toEqual([
      'days_to_close',
      'amount',
      'seats',
    ])
  })

  test('a split scatter renames its series values after its axes', () => {
    const split = widget({
      type: 'scatter',
      x: 'days_to_close',
      y: 'amount',
      size: 'seats',
      series: 'segment',
      columns: { SMB: { label: 'Small business' } },
    })
    const res = result(
      [{ name: 'segment', kind: 'string' }, { name: 'days_to_close' }, { name: 'amount' }, { name: 'seats' }],
      [
        { segment: 'Enterprise', days_to_close: 90, amount: 120_000, seats: 400 },
        { segment: 'SMB', days_to_close: 21, amount: 8000, seats: 25 },
      ],
    )
    expect(seriesEntries(split, res)).toEqual([
      { key: 'days_to_close', label: '', placeholder: 'Days to close', combo: null, dashed: null },
      { key: 'amount', label: '', placeholder: 'Amount', combo: null, dashed: null },
      { key: 'seats', label: '', placeholder: 'Seats', combo: null, dashed: null },
      { key: 'Enterprise', label: '', placeholder: 'Enterprise', combo: null, dashed: null },
      { key: 'SMB', label: 'Small business', placeholder: 'SMB', combo: null, dashed: null },
    ])
  })

  test('a pie renames its slices and a funnel its steps, under the value the chart looks a label up by', () => {
    const stages = result(
      [{ name: 'stage', kind: 'string' }, { name: 'deals' }],
      [
        { stage: 'Lead', deals: 10 },
        { stage: 'Won', deals: 3 },
        { stage: null, deals: 1 },
      ],
    )
    const renamed = { Won: { label: 'Closed won' } }
    const entries = [
      { key: 'Lead', label: '', placeholder: 'Lead', combo: null, dashed: null },
      { key: 'Won', label: 'Closed won', placeholder: 'Won', combo: null, dashed: null },
      { key: '(none)', label: '', placeholder: '(none)', combo: null, dashed: null },
    ]
    expect(seriesEntries(widget({ type: 'pie', x: 'stage', y: 'deals', columns: renamed }), stages)).toEqual(
      entries,
    )
    expect(
      seriesEntries(widget({ type: 'funnel', x: 'stage', y: 'deals', columns: renamed }), stages),
    ).toEqual(entries)
    expect(seriesEntries(widget({ type: 'pie', y: 'deals' }), stages).map(({ key }) => key)).toEqual([
      'Lead',
      'Won',
      '(none)',
    ])
  })

  test('a waterfall renames its steps, as a funnel does', () => {
    const steps = result([{ name: 'step', kind: 'string' }, { name: 'change' }], [{ step: 'New', change: 5 }])
    expect(seriesEntries(widget({ type: 'waterfall', x: 'step', y: 'change' }), steps)).toEqual([
      { key: 'New', label: '', placeholder: 'New', combo: null, dashed: null },
    ])
  })

  test('returns empty for tables and KPIs', () => {
    expect(seriesEntries(widget({ type: 'table' }), result([{ name: 'a' }]))).toEqual([])
    expect(seriesEntries(widget({ type: 'kpi' }), result([{ name: 'value' }]))).toEqual([])
  })
})

describe('withColumnLabel', () => {
  test('sets a label and drops empty labels and empty column configs', () => {
    expect(withColumnLabel(undefined, 'revenue', 'Net revenue')).toEqual({
      revenue: { label: 'Net revenue' },
    })
    expect(withColumnLabel({ revenue: { label: 'Net revenue' } }, 'revenue', '   ')).toBeUndefined()
    expect(withColumnLabel({ revenue: { label: 'Net revenue', color: 'chart-2' } }, 'revenue', '')).toEqual({
      revenue: { color: 'chart-2' },
    })
  })
})

describe('withSeriesCombo', () => {
  test('omits default mark and left axis, and materializes y when y was omitted', () => {
    const inferred = widget({ type: 'bar', x: 'month' })
    const cols = [{ name: 'month' }, { name: 'revenue' }, { name: 'win_rate' }]
    expect(withSeriesCombo(inferred, cols, 'win_rate', { mark: 'line' })).toEqual({
      columns: { win_rate: { mark: 'line' } },
      y: ['revenue', 'win_rate'],
    })

    const withCombo = widget({
      type: 'bar',
      x: 'month',
      y: ['revenue', 'win_rate'],
      columns: { win_rate: { mark: 'line', axis: 'right', dashed: true } },
    })
    expect(withSeriesCombo(withCombo, cols, 'win_rate', { mark: 'bar' })).toEqual({
      columns: { win_rate: { axis: 'right' } },
    })
    expect(withSeriesCombo(withCombo, cols, 'win_rate', { mark: 'bar', axis: 'left' })).toEqual({
      columns: undefined,
    })
  })
})

describe('withSeriesDashed', () => {
  test('sets dashed on line, area, and combo line series and clears false back to undefined', () => {
    expect(withSeriesDashed(undefined, 'revenue', true)).toEqual({ revenue: { dashed: true } })
    expect(withSeriesDashed({ revenue: { dashed: true } }, 'revenue', false)).toBeUndefined()
    expect(withSeriesDashed({ revenue: { dashed: true, color: 'chart-2' } }, 'revenue', false)).toEqual({
      revenue: { color: 'chart-2' },
    })

    const comboBar = widget({
      type: 'bar',
      x: 'month',
      y: ['revenue', 'target'],
      columns: { target: { mark: 'line', dashed: true } },
    })
    expect(seriesEntries(comboBar, undefined).map((entry) => [entry.key, entry.dashed])).toEqual([
      ['revenue', null],
      ['target', true],
    ])
  })
})
