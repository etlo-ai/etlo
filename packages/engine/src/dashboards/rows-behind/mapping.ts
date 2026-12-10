import type { ComparisonKind, Grain } from '@etlo/calendar'
import type { QueryParams } from '../../shared/query-params.ts'
import type { QueryResult, WidgetDef } from '../../shared/types.ts'
import { toNarrowingValue } from '../explore-ranking.ts'
import type { CompiledQuery } from '../filters.ts'
import {
  bucketPredicate,
  columnPredicate,
  createParamBinder,
  EMPTY_NARROWABLE,
  strictBucketValue,
  type ExploreNarrowing,
  type NarrowablePart,
  type NarrowablePointParts,
  type NarrowingValue,
  type ParamBinderFn,
  type RowsTargetCheck,
} from './schemas.ts'

export type ChartXTarget =
  | { kind: 'bucket'; column: string; grain: Grain }
  | { kind: 'column'; column: string }
  | { kind: 'missing'; role: 'grain' | 'x'; column: string; sourceRef: string }

export type ChartSeriesTarget =
  | { kind: 'none' }
  | { kind: 'breakdown'; column: string }
  | { kind: 'column'; column: string }
  | { kind: 'missing'; role: 'series' | 'breakdown'; column: string; sourceRef: string }

export type NoneReason =
  | { reason: 'no-rows' }
  | { reason: 'table' }
  | { reason: 'no-result' }
  | { reason: 'kpi-unbucketed-sparkline' }
  | { reason: 'missing-x-declaration'; partialSeries: ChartSeriesTarget }
  | { reason: 'missing-column'; role: 'grain'; column: string; sourceRef: string; available: string[] }

export type PointMapping =
  | ({ kind: 'none' } & NoneReason)
  | { kind: 'kpi-all' }
  | { kind: 'kpi-bucket'; column: string; grain: Grain }
  | { kind: 'chart'; x: ChartXTarget; series: ChartSeriesTarget; available: string[] }

export interface ColumnResolver {
  readonly available: string[]
  resolveGrain(grainColumn: string): { found: string } | { missing: string }
  resolveX(x: string): { found: string } | { missing: string }
  resolveSeries(widget: WidgetDef, query: CompiledQuery): ChartSeriesTarget
}

export interface ProbeBuild {
  predicates: string[]
  params: QueryParams
  description: string[]
}

function bareColumnName(columnRef: string): string {
  const quoted = columnRef.match(/"((?:[^"]|"")+)"$/)
  if (quoted && quoted[1] !== undefined) return quoted[1].replaceAll('""', '"')
  const dot = columnRef.lastIndexOf('.')
  return dot === -1 ? columnRef : columnRef.slice(dot + 1)
}

export function sqlColumnResolver(rowsColumns: QueryResult['columns']): ColumnResolver {
  const byLower = new Map(rowsColumns.map((column) => [column.name.toLowerCase(), column.name]))
  const available = rowsColumns.map((column) => column.name)
  return {
    available,
    resolveGrain(grainColumn) {
      const bare = bareColumnName(grainColumn)
      const found = byLower.get(bare.toLowerCase())
      return found !== undefined ? { found } : { missing: bare }
    },
    resolveX(x) {
      const found = byLower.get(x.toLowerCase())
      return found !== undefined ? { found } : { missing: x }
    },
    resolveSeries(widget, query) {
      if (widget.breakdowns !== undefined) {
        if (query.breakdown === null) return { kind: 'none' }
        const found = byLower.get(query.breakdown.toLowerCase())
        return found !== undefined
          ? { kind: 'breakdown', column: found }
          : { kind: 'missing', role: 'breakdown', column: query.breakdown, sourceRef: query.breakdown }
      }
      if (!widget.series) return { kind: 'none' }
      const found = byLower.get(widget.series.toLowerCase())
      return found !== undefined
        ? { kind: 'column', column: found }
        : { kind: 'missing', role: 'series', column: widget.series, sourceRef: widget.series }
    },
  }
}

function assertFiniteValue(column: string, value: NarrowingValue): void {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`Narrowing value for "${column}" must be a finite number`)
  }
}

export function deduplicateNarrowings(
  narrowings: readonly ExploreNarrowing[],
  allowedNames: readonly string[],
  onMissing: (column: string, available: string) => string,
  columnAliases?: ReadonlyMap<string, string>,
): ExploreNarrowing[] {
  const byLower = new Map<string, string>()
  for (const name of allowedNames) {
    const lower = name.toLowerCase()
    if (!byLower.has(lower)) byLower.set(lower, name)
  }
  const available = [...byLower.values()].join(', ')
  const chosen = new Map<string, ExploreNarrowing>()
  for (const entry of narrowings) {
    assertFiniteValue(entry.column, entry.value)
    const lower = entry.column.toLowerCase()
    const canonical = byLower.get(lower)
    if (canonical === undefined) throw new Error(onMissing(entry.column, available))
    const dedupKey = (columnAliases?.get(lower) ?? lower).toLowerCase()
    chosen.delete(dedupKey)
    chosen.set(dedupKey, { column: canonical, value: entry.value })
  }
  return [...chosen.values()]
}

function resolveKpiMapping(
  query: CompiledQuery,
  resolver: ColumnResolver,
  result: QueryResult | null,
): PointMapping {
  if (query.grain !== null && query.grainColumn !== null) {
    const looked = resolver.resolveGrain(query.grainColumn)
    if ('missing' in looked) {
      return {
        kind: 'none',
        reason: 'missing-column',
        role: 'grain',
        column: looked.missing,
        sourceRef: query.grainColumn,
        available: resolver.available,
      }
    }
    if (result === null) return { kind: 'none', reason: 'no-result' }
    return { kind: 'kpi-bucket', column: looked.found, grain: query.grain }
  }
  if (result === null) return { kind: 'none', reason: 'no-result' }
  if (result.rows.length > 1) return { kind: 'none', reason: 'kpi-unbucketed-sparkline' }
  return { kind: 'kpi-all' }
}

function resolveChartX(widgetX: string, query: CompiledQuery, resolver: ColumnResolver): ChartXTarget {
  if (query.grain !== null && query.grainColumn !== null) {
    const looked = resolver.resolveGrain(query.grainColumn)
    if ('found' in looked) return { kind: 'bucket', column: looked.found, grain: query.grain }
    return { kind: 'missing', role: 'grain', column: looked.missing, sourceRef: query.grainColumn }
  }
  const looked = resolver.resolveX(widgetX)
  if ('found' in looked) return { kind: 'column', column: looked.found }
  return { kind: 'missing', role: 'x', column: looked.missing, sourceRef: widgetX }
}

export function resolvePointMapping(
  widget: WidgetDef,
  query: CompiledQuery,
  resolver: ColumnResolver | null,
  result: QueryResult | null,
): PointMapping {
  if (widget.type === 'table') return { kind: 'none', reason: 'table' }
  if (resolver === null) return { kind: 'none', reason: 'no-rows' }
  if (widget.type === 'kpi') return resolveKpiMapping(query, resolver, result)
  const series = resolver.resolveSeries(widget, query)
  if (!widget.x) return { kind: 'none', reason: 'missing-x-declaration', partialSeries: series }
  return {
    kind: 'chart',
    x: resolveChartX(widget.x, query, resolver),
    series,
    available: resolver.available,
  }
}

export function noneMappingError(
  widget: WidgetDef,
  mapping: NoneReason,
  availableColumns: readonly string[],
): Error {
  const available = availableColumns.join(', ')
  switch (mapping.reason) {
    case 'no-rows':
      return new Error(
        `Widget "${widget.id}" does not state its rows; add a rows query to view rows behind a point`,
      )
    case 'table':
      return new Error(`Table widget "${widget.id}" has no grouped points to narrow to`)
    case 'missing-x-declaration':
      return new Error(
        `Cannot narrow by x column (widget "${widget.id}" declares no x): it is not a column in rows (rows selects: ${available})`,
      )
    case 'missing-column':
      return new Error(
        `Cannot narrow by bucket column "${mapping.column}": it is not a column in rows (rows selects: ${mapping.available.join(', ')})`,
      )
    case 'kpi-unbucketed-sparkline':
      return new Error(
        `KPI sparkline on "${widget.id}" is not bucketed by {{grain}}; rows behind a sparkline require {{grain: <column>}}`,
      )
    case 'no-result':
      return new Error(`Widget "${widget.id}" has no result to narrow`)
  }
}

function chartXPart(target: ChartXTarget): NarrowablePart | null {
  switch (target.kind) {
    case 'bucket':
      return { kind: 'bucket', column: target.column }
    case 'column':
      return { kind: 'column', column: target.column }
    case 'missing':
      return null
  }
}

function chartSeriesPart(target: ChartSeriesTarget): NarrowablePart | null {
  switch (target.kind) {
    case 'breakdown':
      return { kind: 'breakdown', column: target.column }
    case 'column':
      return { kind: 'column', column: target.column }
    case 'none':
    case 'missing':
      return null
  }
}

function kpiComparisonRows(
  result: QueryResult | null,
  comparison: ComparisonKind | null,
): ComparisonKind | null {
  const drawsComparison = result !== null && result.columns.some((column) => column.name === 'previous')
  return drawsComparison ? comparison : null
}

export function narrowableFromMapping(
  mapping: PointMapping,
  result: QueryResult | null,
  comparison: ComparisonKind | null,
): NarrowablePointParts {
  switch (mapping.kind) {
    case 'none':
      if (mapping.reason === 'missing-x-declaration') {
        const series = chartSeriesPart(mapping.partialSeries)
        return series === null ? EMPTY_NARROWABLE : { ...EMPTY_NARROWABLE, series }
      }
      return EMPTY_NARROWABLE
    case 'kpi-all':
      return {
        x: null,
        series: null,
        kpi: 'all',
        rowsBehind: true,
        comparisonRows: kpiComparisonRows(result, comparison),
      }
    case 'kpi-bucket':
      return {
        x: { kind: 'bucket', column: mapping.column },
        series: null,
        kpi: 'last-bucket',
        rowsBehind: true,
        comparisonRows: kpiComparisonRows(result, comparison),
      }
    case 'chart': {
      const x = chartXPart(mapping.x)
      const series = chartSeriesPart(mapping.series)
      const rowsBehind = mapping.x.kind !== 'missing' && mapping.series.kind !== 'missing'
      return { x, series, kpi: null, rowsBehind, comparisonRows: null }
    }
  }
}

export function checkTargetFromMapping(mapping: PointMapping): RowsTargetCheck {
  if (mapping.kind === 'kpi-all' || mapping.kind === 'kpi-bucket') return { kind: 'ok' }
  if (mapping.kind === 'none') {
    if (mapping.reason === 'missing-x-declaration') return { kind: 'missing-x-declaration' }
    if (mapping.reason === 'missing-column') {
      return {
        kind: 'missing-column',
        role: mapping.role,
        column: mapping.column,
        sourceRef: mapping.sourceRef,
        available: mapping.available,
      }
    }
    return { kind: 'ok' }
  }
  if (mapping.x.kind === 'missing') {
    return {
      kind: 'missing-column',
      role: mapping.x.role,
      column: mapping.x.column,
      sourceRef: mapping.x.sourceRef,
      available: mapping.available,
    }
  }
  if (mapping.series.kind === 'missing') {
    return {
      kind: 'missing-column',
      role: mapping.series.role,
      column: mapping.series.column,
      sourceRef: mapping.series.sourceRef,
      available: mapping.available,
    }
  }
  return { kind: 'ok' }
}

function kpiBucketColumn(widget: WidgetDef, query: CompiledQuery, result: QueryResult): string | null {
  const names = result.columns.map((column) => column.name)
  const grainName = query.grainColumn ? bareColumnName(query.grainColumn) : null
  const preferred = [widget.x, grainName].find(
    (name) => name !== undefined && name !== null && names.includes(name),
  )
  if (preferred !== undefined) return preferred
  return names.find((name) => name !== 'value' && name !== 'previous' && name !== 'goal') ?? null
}

export function buildKpiBucketPredicates(
  widget: WidgetDef,
  query: CompiledQuery,
  shaped: QueryResult,
  column: string,
  grain: Grain,
  pointX: NarrowingValue | undefined,
  bind: ParamBinderFn,
): string[] {
  if (pointX !== undefined) {
    return [bucketPredicate(bind, column, grain, strictBucketValue(column, pointX))]
  }
  const lastRow = shaped.rows.at(-1)
  if (lastRow === undefined) return ['FALSE']
  const bucketCol = kpiBucketColumn(widget, query, shaped)
  if (bucketCol === null) {
    throw new Error(`Cannot determine sparkline bucket column for KPI widget "${widget.id}"`)
  }
  const value = toNarrowingValue(lastRow[bucketCol])
  return [bucketPredicate(bind, column, grain, strictBucketValue(column, value))]
}

function isNonZeroValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== 0
}

function yColumnsOf(widget: WidgetDef, result: QueryResult): string[] {
  if (widget.y !== undefined) return Array.isArray(widget.y) ? widget.y : [widget.y]
  return result.columns
    .filter((column) => column.name !== widget.x && column.name !== widget.series)
    .map((column) => column.name)
}

function addProbeColumn(build: ProbeBuild, bind: ParamBinderFn, column: string, value: unknown): void {
  build.predicates.push(columnPredicate(bind, column, toNarrowingValue(value)))
  build.description.push(
    value === null || value === undefined ? `${column} = null` : `${column} = ${JSON.stringify(value)}`,
  )
}

function addProbeBucket(
  build: ProbeBuild,
  bind: ParamBinderFn,
  column: string,
  grain: Grain,
  value: unknown,
): void {
  const text = value === null || value === undefined ? null : String(value)
  build.predicates.push(bucketPredicate(bind, column, grain, text))
  build.description.push(text === null ? 'bucket = null' : `bucket = ${JSON.stringify(value)}`)
}

function buildChartProbe(
  widget: WidgetDef,
  x: ChartXTarget,
  series: ChartSeriesTarget,
  result: QueryResult,
  build: ProbeBuild,
  bind: ParamBinderFn,
): ProbeBuild | null {
  if (x.kind === 'missing' || series.kind === 'missing' || widget.x === undefined) return null
  const ys = yColumnsOf(widget, result)
  const point = result.rows.find((row) => ys.some((column) => isNonZeroValue(row[column])))
  if (!point) return null
  if (x.kind === 'bucket') addProbeBucket(build, bind, x.column, x.grain, point[widget.x])
  else addProbeColumn(build, bind, x.column, point[widget.x])
  if ((series.kind === 'breakdown' || series.kind === 'column') && widget.series !== undefined) {
    addProbeColumn(build, bind, series.column, point[widget.series])
  }
  return build
}

export function buildProbe(
  widget: WidgetDef,
  query: CompiledQuery,
  compiledRowsParams: QueryParams,
  rowsColumns: QueryResult['columns'],
  result: QueryResult,
): ProbeBuild | null {
  const mapping = resolvePointMapping(widget, query, sqlColumnResolver(rowsColumns), result)
  const params: QueryParams = { ...compiledRowsParams }
  const bind = createParamBinder(Object.keys(params).length, params)
  const build: ProbeBuild = { predicates: [], params, description: [] }
  const lastRow = result.rows.at(-1)
  switch (mapping.kind) {
    case 'none':
      return null
    case 'kpi-all':
      return lastRow !== undefined && isNonZeroValue(lastRow.value) ? build : null
    case 'kpi-bucket': {
      if (lastRow === undefined || !isNonZeroValue(lastRow.value)) return null
      const bucketCol = kpiBucketColumn(widget, query, result)
      if (bucketCol === null) return null
      addProbeBucket(build, bind, mapping.column, mapping.grain, lastRow[bucketCol])
      return build
    }
    case 'chart':
      return buildChartProbe(widget, mapping.x, mapping.series, result, build, bind)
  }
}
