import { comparisonLabel } from '@etlo/calendar'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { printStyle } from '~/features/dashboard/widgets/print-style'
import type { ExploreCalculation, ExploreComparisonData, ExploreRawPoint, WidgetDef } from '~/lib/engine'

export interface ExploreCopyData {
  widget: { result: Result | null }
  comparisonData: ExploreComparisonData | null
  calculation: ExploreCalculation | null
  rawSeries: ExploreRawPoint[] | null
}

export function widgetDataText(widget: WidgetDef, result: Result) {
  const header = result.columns.map((column) => widget.columns?.[column.name]?.label ?? column.name)
  const lines = [header.map(cell).join('\t')]
  for (const row of result.rows) {
    const values = result.columns.map((column) => cell(row[column.name]))
    lines.push(values.join('\t'))
  }
  return lines.join('\n')
}

function inferredMetricColumn(result: Result, xCol: string, series: string | undefined): string | undefined {
  const numeric = result.columns.find(
    (column) => column.kind === 'number' && column.name !== xCol && column.name !== series,
  )
  return numeric?.name ?? result.columns.find((column) => column.name !== xCol)?.name
}

function resolveSingleSeriesColumns(
  widget: WidgetDef,
  result: Result,
): { xCol: string; yCol: string } | null {
  const xCol = widget.x ?? result.columns[0]?.name
  if (!xCol) return null
  const yCol =
    typeof widget.y === 'string'
      ? widget.y
      : Array.isArray(widget.y) && widget.y.length === 1
        ? widget.y[0]
        : inferredMetricColumn(result, xCol, widget.series)
  return yCol ? { xCol, yCol } : null
}

function exploreHeader(
  widget: WidgetDef,
  xCol: string,
  yCol: string,
  hasRaw: boolean,
  comparisonData: ExploreComparisonData | null,
  isPercent: boolean,
): string[] {
  const header = [widget.columns?.[xCol]?.label ?? xCol, widget.columns?.[yCol]?.label ?? yCol]
  if (hasRaw) header.push('Raw')
  if (comparisonData !== null) {
    header.push('Prior bucket', comparisonLabel(comparisonData.kind), 'Delta')
    if (!isPercent) header.push('Delta %')
  }
  return header
}

function comparisonCells(
  comparisonData: ExploreComparisonData,
  index: number,
  isPercent: boolean,
): unknown[] {
  const point = comparisonData.points[index]
  if (!point) return isPercent ? [null, null, null] : [null, null, null, null]
  return isPercent
    ? [point.comparisonBucket, point.comparisonValue, point.delta]
    : [point.comparisonBucket, point.comparisonValue, point.delta, point.deltaPercent]
}

function exploreRowCells(
  row: Record<string, unknown>,
  index: number,
  xCol: string,
  yCol: string,
  rawSeries: readonly ExploreRawPoint[] | null,
  comparisonData: ExploreComparisonData | null,
  isPercent: boolean,
): string[] {
  const values: unknown[] = [row[xCol], row[yCol]]
  if (rawSeries !== null) values.push(rawSeries[index]?.value ?? null)
  if (comparisonData !== null) values.push(...comparisonCells(comparisonData, index, isPercent))
  return values.map(cell)
}

export function exploreDataText(widget: WidgetDef, data: ExploreCopyData): string {
  const result = data.widget.result
  if (!result) return ''
  const rawSeries = data.calculation?.kind === 'rolling' ? data.rawSeries : null
  if (data.comparisonData === null && rawSeries === null) return widgetDataText(widget, result)
  const columns = resolveSingleSeriesColumns(widget, result)
  if (!columns) return widgetDataText(widget, result)
  const isPercent = printStyle(widget, columns.yCol).format === 'percent'
  const header = exploreHeader(
    widget,
    columns.xCol,
    columns.yCol,
    rawSeries !== null,
    data.comparisonData,
    isPercent,
  )
  const lines = [header.map(cell).join('\t')]
  for (const [index, row] of result.rows.entries()) {
    lines.push(
      exploreRowCells(row, index, columns.xCol, columns.yCol, rawSeries, data.comparisonData, isPercent).join(
        '\t',
      ),
    )
  }
  return lines.join('\n')
}

function cell(value: unknown) {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  if (!/[\t\n\r"]/.test(text)) return text
  return `"${text.replace(/"/g, '""')}"`
}
