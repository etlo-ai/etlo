import { describe, expect, test } from 'bun:test'
import type { ColumnKind, QueryResult, ReferenceLine, WidgetDef } from '../shared/types.ts'
import { widgetProblem } from './widget-validation.ts'

const typed = (columns: [string, ColumnKind][], rows: Record<string, unknown>[] = []): QueryResult => ({
  columns: columns.map(([name, kind]) => ({
    name,
    type: kind === 'number' ? 'DOUBLE' : kind === 'date' ? 'DATE' : 'VARCHAR',
    kind,
  })),
  rows,
})

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'line',
  sql: '',
  ...overrides,
})

describe('chart styling validation', () => {
  const seriesData = typed(
    [
      ['month', 'date'],
      ['segment', 'string'],
      ['revenue', 'number'],
      ['target', 'number'],
    ],
    [{ month: '2026-01-01', segment: 'Enterprise', revenue: 100, target: 120 }],
  )

  test('validates legend, missing, donut, and xAxis widget types', () => {
    expect(
      widgetProblem(widget({ type: 'bar', x: 'month', y: 'revenue', legend: 'right' }), seriesData),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'pie', x: 'segment', y: 'revenue', legend: 'none' }), seriesData),
    ).toBeNull()
    expect(widgetProblem(widget({ type: 'table', legend: 'top' }), seriesData)).toContain('legend')
    expect(
      widgetProblem(widget({ type: 'waterfall', x: 'segment', y: 'revenue', legend: 'top' }), seriesData),
    ).toContain('legend')

    expect(
      widgetProblem(widget({ type: 'line', x: 'month', y: 'revenue', missing: 'connect' }), seriesData),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'area', x: 'month', y: 'revenue', missing: 'zero' }), seriesData),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'bar', x: 'month', y: 'revenue', missing: 'zero' }), seriesData),
    ).toContain('missing')

    expect(
      widgetProblem(widget({ type: 'pie', x: 'segment', y: 'revenue', donut: false }), seriesData),
    ).toBeNull()
    expect(
      widgetProblem(widget({ type: 'bar', x: 'month', y: 'revenue', donut: false }), seriesData),
    ).toContain('donut')

    expect(
      widgetProblem(
        widget({ type: 'line', x: 'month', y: 'revenue', xAxis: { label: 'Month' } }),
        seriesData,
      ),
    ).toBeNull()
    expect(
      widgetProblem(
        widget({ type: 'waterfall', x: 'segment', y: 'revenue', xAxis: { label: 'Stage' } }),
        seriesData,
      ),
    ).toBeNull()
    expect(
      widgetProblem(
        widget({ type: 'pie', x: 'segment', y: 'revenue', xAxis: { label: 'Slice' } }),
        seriesData,
      ),
    ).toContain('xAxis')
    expect(widgetProblem(widget({ type: 'table', xAxis: { label: 'Col' } }), seriesData)).toContain('xAxis')
  })

  test('validates columns.<c>.dashed on line, area, and combo line series', () => {
    expect(
      widgetProblem(
        widget({ type: 'line', x: 'month', y: 'revenue', columns: { revenue: { dashed: true } } }),
        seriesData,
      ),
    ).toBeNull()
    expect(
      widgetProblem(
        widget({
          type: 'area',
          x: 'month',
          y: 'revenue',
          series: 'segment',
          columns: { Enterprise: { dashed: true } },
        }),
        seriesData,
      ),
    ).toBeNull()
    expect(
      widgetProblem(
        widget({
          type: 'bar',
          x: 'month',
          y: ['revenue', 'target'],
          columns: { target: { mark: 'line', dashed: true } },
        }),
        seriesData,
      ),
    ).toBeNull()
    expect(
      widgetProblem(
        widget({
          type: 'bar',
          x: 'month',
          y: ['revenue', 'target'],
          columns: { target: { dashed: true } },
        }),
        seriesData,
      ),
    ).toContain('columns.target.dashed')
    expect(
      widgetProblem(
        widget({
          type: 'line',
          x: 'month',
          y: ['revenue', 'target'],
          columns: { revenue: { mark: 'bar', dashed: true } },
        }),
        seriesData,
      ),
    ).toContain('columns.revenue.dashed')
    expect(
      widgetProblem(widget({ type: 'table', columns: { revenue: { dashed: true } } }), seriesData),
    ).toContain('columns.revenue.dashed')
  })

  test('validates referenceLines for goal lines, shaded bands, and vertical event markers', () => {
    const lineWidget = (referenceLines: ReferenceLine[]) =>
      widgetProblem(widget({ type: 'line', x: 'month', y: 'revenue', referenceLines }), seriesData)
    const malformedLine = (entry: Record<string, unknown>) => lineWidget([entry as unknown as ReferenceLine])

    expect(lineWidget([{ value: 100, label: 'Goal' }])).toBeNull()
    expect(lineWidget([{ value: 80, to: 120, label: 'Target band' }])).toBeNull()
    expect(lineWidget([{ x: '2026-01-01', label: 'Launch' }])).toBeNull()
    expect(lineWidget([{ x: 30, label: 'SLA' }])).toBeNull()

    expect(malformedLine({})).toContain('referenceLines[0]')
    expect(malformedLine({ x: '2026-01-01', value: 100 })).toContain('referenceLines[0]')
    expect(malformedLine({ x: '2026-01-01', to: 120 })).toContain('referenceLines[0]')
    expect(malformedLine({ to: 120 })).toContain('referenceLines[0]')
    expect(lineWidget([{ value: 120, to: 100 }])).toContain('referenceLines[0].to')
    expect(lineWidget([{ value: 100, to: 100 }])).toContain('referenceLines[0].to')
    expect(lineWidget([{ x: '   ' }])).toContain('referenceLines[0].x')
    expect(lineWidget([{ x: Number.NaN }])).toContain('referenceLines[0].x')
    expect(lineWidget([{ value: Number.POSITIVE_INFINITY }])).toContain('referenceLines[0].value')
  })
})
