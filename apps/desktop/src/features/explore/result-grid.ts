import { comparisonLabel, type Grain } from '@etlo/calendar'
import type { GridColumn, GridDeltaTone } from '~/components/data-grid/column-header-store'
import { GRAIN_LABELS, grainLabel } from '~/features/dashboard/filters/grain'
import { comparisonBucketLabel } from '~/features/dashboard/widgets/chart-overlay'
import { asArray, chartSeries, effectiveSeries, type Result } from '~/features/dashboard/widgets/chart-series'
import { printStyle } from '~/features/dashboard/widgets/print-style'
import type {
  ExploreCalculation,
  ExploreComparisonData,
  ExploreRawPoint,
  SortSpec,
  WidgetDef,
} from '~/lib/engine'
import { humanize } from '~/lib/format'

type Row = Record<string, unknown>

export interface ResultGrid {
  columns: GridColumn[]
  rows: Row[]
  rowIndices: number[]
  cellNotes: Record<string, (string | null)[]>
}

interface Shown {
  widget: WidgetDef
  result: Result
  breakdown: string | null
  grain: Grain | null
  currency: string | undefined
  sort: SortSpec[]
  comparisonData: ExploreComparisonData | null
  calculation: ExploreCalculation | null
  rawSeries: ExploreRawPoint[] | null
}

function compareDirectional(a: unknown, b: unknown, desc: boolean): number {
  if (a === b) return 0
  if (a === null || a === undefined) return 1
  if (b === null || b === undefined) return -1
  const order = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))
  return desc ? -order : order
}

interface IndexedRow {
  row: Row
  sourceIndex: number
}

function sortIndexed(rows: Row[], sort: SortSpec[]): IndexedRow[] {
  const indexed = rows.map((row, sourceIndex) => ({ row, sourceIndex }))
  if (sort.length === 0) return indexed
  return indexed.toSorted((a, b) => {
    for (const { column, desc } of sort) {
      const order = compareDirectional(a.row[column], b.row[column], Boolean(desc))
      if (order !== 0) return order
    }
    return 0
  })
}

const SERIES_STAY_ROWS = new Set<WidgetDef['type']>(['pivot', 'cohort', 'scatter'])

function splitBySeries({ widget, breakdown }: Shown): boolean {
  if (SERIES_STAY_ROWS.has(widget.type) || widget.x === undefined || asArray(widget.y).length === 0) {
    return false
  }
  return effectiveSeries(widget, breakdown) !== undefined
}

function uniqueColumnName(label: string, taken: Set<string>, suffix: string): string {
  let name = label
  while (taken.has(name)) name = `${name} (${suffix})`
  taken.add(name)
  return name
}

function bucketColumnName(label: string, series: readonly { label: string }[]): string {
  const taken = new Set(series.map((one) => one.label))
  return uniqueColumnName(label, taken, 'x axis')
}

function bucketsBySeries({ widget, result, breakdown, grain, currency, sort }: Shown): ResultGrid {
  const { x, series, data } = chartSeries(widget, result, breakdown)
  const bucket = bucketColumnName(grain === null ? humanize(x) : GRAIN_LABELS[grain], series)
  const named = data.map((row) => ({
    [bucket]: row[x],
    ...Object.fromEntries(series.map((one) => [one.label, row[one.key] ?? null])),
  }))
  const ordered = sortIndexed(named, sort)
  return {
    columns: [
      { name: bucket, type: 'VARCHAR', kind: 'string' },
      ...series.map((one): GridColumn => ({
        name: one.label,
        type: 'DOUBLE',
        kind: 'number',
        print: { ...one.print, currency },
      })),
    ],
    rows: ordered.map(({ row }) =>
      grain === null ? row : { ...row, [bucket]: grainLabel(row[bucket], grain) },
    ),
    rowIndices: ordered.map(({ sourceIndex }) => sourceIndex),
    cellNotes: {},
  }
}

function activeComparisonData(shown: Shown): ExploreComparisonData | null {
  const data = shown.comparisonData
  return data && data.points.length > 0 ? data : null
}

function activeRawSeries(shown: Shown): ExploreRawPoint[] | null {
  if (shown.calculation?.kind !== 'rolling') return null
  const raw = shown.rawSeries
  return raw && raw.length > 0 ? raw : null
}

function singleNumericColumn(widget: WidgetDef, result: Result, x: string): string | null {
  const named = asArray(widget.y)
  if (named.length > 0) return named.length === 1 ? (named[0] ?? null) : null
  const numeric = result.columns.filter(
    (column) => column.kind === 'number' && column.name !== x && column.name !== widget.series,
  )
  return numeric.length === 1 ? (numeric[0]?.name ?? null) : null
}

function singleSeriesColumns(widget: WidgetDef, result: Result, breakdown: string | null): boolean {
  const x = widget.x ?? result.columns[0]?.name
  if (!x) return false
  if (effectiveSeries(widget, breakdown) !== undefined) return false
  return singleNumericColumn(widget, result, x) !== null
}

function hasAdaptedSeries(shown: Shown): boolean {
  if (SERIES_STAY_ROWS.has(shown.widget.type) || shown.grain === null) return false
  if (!singleSeriesColumns(shown.widget, shown.result, shown.breakdown)) return false
  return activeComparisonData(shown) !== null || activeRawSeries(shown) !== null
}

interface AdaptedColumnNames {
  bucket: string
  metric: string
  raw: string | null
  comparison: string | null
  delta: string | null
  deltaPercent: string | null
}

function adaptedColumnNames(
  grain: Grain,
  metricLabel: string,
  hasRaw: boolean,
  comparisonData: ExploreComparisonData | null,
  isPercent: boolean,
): AdaptedColumnNames {
  const taken = new Set<string>([metricLabel])
  const bucket = uniqueColumnName(GRAIN_LABELS[grain], taken, 'x axis')
  const raw = hasRaw ? uniqueColumnName('Raw', taken, 'bucket') : null
  if (comparisonData === null) {
    return { bucket, metric: metricLabel, raw, comparison: null, delta: null, deltaPercent: null }
  }
  const compLabel = comparisonLabel(comparisonData.kind)
  const comparison = uniqueColumnName(compLabel, taken, 'comparison')
  const delta = uniqueColumnName('Δ', taken, 'delta')
  const deltaPercent = isPercent ? null : uniqueColumnName('Δ %', taken, 'percent')
  return { bucket, metric: metricLabel, raw, comparison, delta, deltaPercent }
}

function adaptedColumns(
  names: AdaptedColumnNames,
  metricPrint: GridColumn['print'],
  isPercent: boolean,
  deltaTone: GridDeltaTone,
): GridColumn[] {
  const columns: GridColumn[] = [
    { name: names.bucket, type: 'VARCHAR', kind: 'string', mono: true },
    { name: names.metric, type: 'DOUBLE', kind: 'number', print: metricPrint, emptyText: '—' },
  ]
  if (names.raw !== null) {
    columns.push({
      name: names.raw,
      type: 'DOUBLE',
      kind: 'number',
      print: metricPrint,
      muted: true,
      emptyText: '—',
    })
  }
  if (names.comparison !== null) {
    columns.push({
      name: names.comparison,
      type: 'DOUBLE',
      kind: 'number',
      print: metricPrint,
      emptyText: '—',
    })
  }
  if (names.delta !== null) {
    columns.push({
      name: names.delta,
      type: 'DOUBLE',
      kind: 'number',
      print: metricPrint,
      signed: true,
      points: isPercent,
      deltaTone,
      emptyText: '—',
    })
  }
  if (names.deltaPercent !== null) {
    columns.push({
      name: names.deltaPercent,
      type: 'DOUBLE',
      kind: 'number',
      print: { format: 'percent' },
      signed: true,
      deltaTone,
      emptyText: '—',
    })
  }
  return columns
}

function appendComparisonFields(
  entry: Row,
  names: AdaptedColumnNames,
  point: ExploreComparisonData['points'][number] | undefined,
): void {
  if (names.comparison !== null) entry[names.comparison] = point ? point.comparisonValue : null
  const openDelta = point !== undefined && !point.paceTail
  if (names.delta !== null) entry[names.delta] = openDelta ? point.delta : null
  if (names.deltaPercent !== null) entry[names.deltaPercent] = openDelta ? point.deltaPercent : null
}

function buildAdaptedRow(
  row: Row,
  x: string,
  primaryKey: string,
  names: AdaptedColumnNames,
  rawPoint: ExploreRawPoint | undefined,
  comparisonPoint: ExploreComparisonData['points'][number] | undefined,
): Row {
  const entry: Row = {
    [names.bucket]: row[x],
    [names.metric]: row[primaryKey] ?? null,
  }
  if (names.raw !== null) entry[names.raw] = rawPoint ? rawPoint.value : null
  appendComparisonFields(entry, names, comparisonPoint)
  return entry
}

function buildComparisonNotes(
  comparisonColumn: string | null,
  comparisonData: ExploreComparisonData | null,
  ordered: readonly IndexedRow[],
  grain: Grain,
): Record<string, (string | null)[]> {
  if (comparisonColumn === null || comparisonData === null) return {}
  return {
    [comparisonColumn]: ordered.map(({ sourceIndex }) => {
      const point = comparisonData.points[sourceIndex]
      if (!point || !point.comparisonBucket) return null
      return comparisonBucketLabel(point.comparisonBucket, point.bucket, grain)
    }),
  }
}

function adaptedSeriesGrid(shown: Shown): ResultGrid {
  const { widget, result, breakdown, grain, currency, sort } = shown
  if (grain === null) return asAnswered(shown)
  const xName = widget.x ?? result.columns[0]?.name
  const numericKey = xName ? singleNumericColumn(widget, result, xName) : null
  const resolvedWidget = widget.y === undefined && numericKey !== null ? { ...widget, y: numericKey } : widget
  const { x, series, data } = chartSeries(resolvedWidget, result, breakdown)
  const primary = series[0]
  if (primary === undefined) return asAnswered(shown)
  const comparisonData = activeComparisonData(shown)
  const rawSeries = activeRawSeries(shown)
  const metricPrint = { ...primary.print, currency }
  const isPercent = primary.print.format === 'percent'
  const deltaTone: GridDeltaTone = widget.lowerIsBetter ? 'lower_good' : 'higher_good'
  const names = adaptedColumnNames(grain, primary.label, rawSeries !== null, comparisonData, isPercent)

  const named = data.map((row, index) =>
    buildAdaptedRow(row, x, primary.key, names, rawSeries?.[index], comparisonData?.points[index]),
  )
  const ordered = sortIndexed(named, sort)

  return {
    columns: adaptedColumns(names, metricPrint, isPercent, deltaTone),
    rows: ordered.map(({ row }) => ({ ...row, [names.bucket]: grainLabel(row[names.bucket], grain) })),
    rowIndices: ordered.map(({ sourceIndex }) => sourceIndex),
    cellNotes: buildComparisonNotes(names.comparison, comparisonData, ordered, grain),
  }
}

function asAnswered({ widget, result, currency, sort }: Shown): ResultGrid {
  const measures = new Set(
    widget.type === 'kpi' ? result.columns.map((column) => column.name) : asArray(widget.y),
  )
  const ordered = sortIndexed(result.rows, sort)
  return {
    columns: result.columns.map((column) =>
      column.kind === 'number' && measures.has(column.name)
        ? { ...column, print: { ...printStyle(widget, column.name), currency } }
        : column,
    ),
    rows: ordered.map(({ row }) => row),
    rowIndices: ordered.map(({ sourceIndex }) => sourceIndex),
    cellNotes: {},
  }
}

export function resultGrid(shown: Shown): ResultGrid {
  if (splitBySeries(shown)) return bucketsBySeries(shown)
  if (hasAdaptedSeries(shown)) return adaptedSeriesGrid(shown)
  return asAnswered(shown)
}
