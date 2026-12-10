import {
  MAX_BUCKET_COUNT,
  MONDAY,
  bucketStarts,
  isOpenBucket,
  type Day,
  type Grain,
  type Span,
  type Weekday,
} from '@etlo/calendar'
import type { QueryResult } from '../shared/types.ts'
import type { ExploreCalculation, ExploreComparison } from './explore-availability.ts'
import {
  computeCumulativeValues,
  computeRollingValues,
  detectBucketSuffix,
  extendPaceGrid,
  formatBucketValue,
  materializePrimaryGrid,
  normalizedBucket,
  toFiniteNumber,
  type ExploreGridPlan,
  type ResolvedExploreColumns,
} from './explore-series-grid.ts'

export interface ExploreAlignedPoint {
  bucket: Day
  comparisonBucket: Day | null
  comparisonValue: number | null
  delta: number | null
  deltaPercent: number | null
  paceTail: boolean
}

export interface ExploreComparisonData {
  kind: ExploreComparison
  period: { first: Day; last: Day }
  fullPeriod: { first: Day; last: Day } | null
  paceTarget: number | null
  points: ExploreAlignedPoint[]
}

export interface ExploreRawPoint {
  bucket: Day
  value: number | null
}

export interface TransformSeriesParams {
  completePeriodsOnly: boolean
  grain: Grain
  today: Day
  weekStart?: Weekday
  gridPlan: ExploreGridPlan
  columns: ResolvedExploreColumns
  calculation: ExploreCalculation | null
  primaryResult: QueryResult
  comparisonResult: QueryResult | null
}

export interface TransformedExploreSeries {
  result: QueryResult
  comparisonData: ExploreComparisonData | null
  rawSeries: ExploreRawPoint[] | null
}

interface ComparisonSeriesState {
  kind: ExploreComparison
  toDate: Span
  full: Span | null
  grid: Day[]
  values: (number | null)[]
  paceTarget: number | null
}

interface MultiSeriesGroup {
  value: unknown
  byCol: Map<string, Map<Day, number | null>>
}

function mapSingleSeriesByDay(
  rows: readonly Record<string, unknown>[],
  xCol: string,
  yCol: string,
  grain: Grain,
  weekStart: Weekday,
): { byDay: Map<Day, number | null>; rawXByDay: Map<Day, unknown> } {
  const byDay = new Map<Day, number | null>()
  const rawXByDay = new Map<Day, unknown>()
  for (const row of rows) {
    const day = normalizedBucket(row[xCol], grain, weekStart)
    if (day === null) continue
    byDay.set(day, toFiniteNumber(row[yCol]))
    if (!rawXByDay.has(day)) rawXByDay.set(day, row[xCol])
  }
  return { byDay, rawXByDay }
}

function buildSingleSeriesRow(
  columns: QueryResult['columns'],
  xCol: string,
  yCol: string,
  bucketValue: unknown,
  metricValue: number | null,
): Record<string, unknown> {
  const row: Record<string, unknown> = {}
  for (const column of columns) row[column.name] = null
  row[xCol] = bucketValue
  row[yCol] = metricValue
  return row
}

function computePrimarySingleValues(
  requestedGrid: readonly Day[],
  byDay: ReadonlyMap<Day, number | null>,
  calculation: ExploreCalculation | null,
  grain: Grain,
  bounded: boolean,
  paceCutoff: Day | null,
  weekStart: Weekday,
): { values: (number | null)[]; raw: (number | null)[] | null } {
  if (calculation?.kind === 'rolling') {
    const rolled = computeRollingValues(requestedGrid, byDay, grain, calculation.window, bounded, weekStart)
    return { values: rolled.smoothed, raw: rolled.raw }
  }
  if (calculation?.kind === 'cumulative') {
    return { values: computeCumulativeValues(requestedGrid, byDay, paceCutoff), raw: null }
  }
  return { values: requestedGrid.map((day) => byDay.get(day) ?? null), raw: null }
}

function computeComparisonValues(
  grid: readonly Day[],
  byDay: ReadonlyMap<Day, number | null>,
  calculation: ExploreCalculation | null,
  grain: Grain,
  isPaceTail: boolean,
  weekStart: Weekday,
): { values: (number | null)[]; paceTarget: number | null } {
  if (calculation?.kind === 'rolling') {
    return {
      values: computeRollingValues(grid, byDay, grain, calculation.window, true, weekStart).smoothed,
      paceTarget: null,
    }
  }
  if (calculation?.kind === 'cumulative') {
    const values = computeCumulativeValues(grid, byDay, null)
    return { values, paceTarget: isPaceTail ? (values.at(-1) ?? 0) : null }
  }
  return { values: grid.map((day) => byDay.get(day) ?? null), paceTarget: null }
}

function buildComparisonSeries(
  params: TransformSeriesParams,
  xCol: string,
  yCol: string,
): ComparisonSeriesState | null {
  const { gridPlan, calculation, grain, comparisonResult, weekStart = MONDAY } = params
  const compPlan = gridPlan.comparison
  if (compPlan === null || comparisonResult === null) return null
  const grid = bucketStarts(compPlan.full ?? compPlan.toDate, grain, weekStart)
  const { byDay } = mapSingleSeriesByDay(comparisonResult.rows, xCol, yCol, grain, weekStart)
  const { values, paceTarget } = computeComparisonValues(
    grid,
    byDay,
    calculation,
    grain,
    gridPlan.paceTail,
    weekStart,
  )
  return { kind: compPlan.kind, toDate: compPlan.toDate, full: compPlan.full, grid, values, paceTarget }
}

function computeDelta(
  current: number | null,
  comparisonValue: number | null,
  paceTail: boolean,
): { delta: number | null; deltaPercent: number | null } {
  if (paceTail || current === null || comparisonValue === null) {
    return { delta: null, deltaPercent: null }
  }
  const delta = current - comparisonValue
  const deltaPercent = comparisonValue !== 0 ? delta / Math.abs(comparisonValue) : null
  return { delta, deltaPercent }
}

function alignPoints(
  requestedGrid: readonly Day[],
  primaryValues: readonly (number | null)[],
  compSeries: ComparisonSeriesState | null,
  today: Day,
  isPaceTail: boolean,
): ExploreAlignedPoint[] | null {
  if (compSeries === null) return null
  return requestedGrid.map((bucket, index) => {
    const paceTail = isPaceTail && bucket > today
    const comparisonBucket = compSeries.grid[index] ?? null
    const comparisonValue = compSeries.values[index] ?? null
    const current = primaryValues[index] ?? null
    const { delta, deltaPercent } = computeDelta(current, comparisonValue, paceTail)
    return { bucket, comparisonBucket, comparisonValue, delta, deltaPercent, paceTail }
  })
}

interface CollectSingleSeriesOptions {
  grid: readonly Day[]
  primaryValues: readonly (number | null)[]
  rawValues: readonly (number | null)[] | null
  aligned: readonly ExploreAlignedPoint[] | null
  columns: QueryResult['columns']
  xCol: string
  yCol: string
  rawXByDay: ReadonlyMap<Day, unknown>
  suffix: string
  dropOpen: boolean
  grain: Grain
  today: Day
}

function collectSingleSeriesOutput(options: CollectSingleSeriesOptions): {
  rows: Record<string, unknown>[]
  points: ExploreAlignedPoint[]
  raw: ExploreRawPoint[]
} {
  const {
    grid,
    primaryValues,
    rawValues,
    aligned,
    columns,
    xCol,
    yCol,
    rawXByDay,
    suffix,
    dropOpen,
    grain,
    today,
  } = options
  const rows: Record<string, unknown>[] = []
  const points: ExploreAlignedPoint[] = []
  const raw: ExploreRawPoint[] = []
  for (let index = 0; index < grid.length; index++) {
    const bucket = grid[index]
    if (!bucket || (dropOpen && isOpenBucket(bucket, grain, today))) continue
    rows.push(
      buildSingleSeriesRow(
        columns,
        xCol,
        yCol,
        formatBucketValue(bucket, rawXByDay, suffix),
        primaryValues[index] ?? null,
      ),
    )
    const point = aligned?.[index]
    if (point) points.push(point)
    if (rawValues) raw.push({ bucket, value: rawValues[index] ?? null })
  }
  return { rows, points, raw }
}

function buildEmptyComparisonData(gridPlan: ExploreGridPlan): ExploreComparisonData | null {
  const compPlan = gridPlan.comparison
  if (compPlan === null) return null
  return {
    kind: compPlan.kind,
    period: { first: compPlan.toDate.first, last: compPlan.toDate.last },
    fullPeriod: compPlan.full ? { first: compPlan.full.first, last: compPlan.full.last } : null,
    paceTarget: gridPlan.paceTail ? 0 : null,
    points: [],
  }
}

function finalizeComparisonData(
  compSeries: ComparisonSeriesState | null,
  points: ExploreAlignedPoint[],
): ExploreComparisonData | null {
  if (compSeries === null) return null
  return {
    kind: compSeries.kind,
    period: { first: compSeries.toDate.first, last: compSeries.toDate.last },
    fullPeriod: compSeries.full ? { first: compSeries.full.first, last: compSeries.full.last } : null,
    paceTarget: compSeries.paceTarget,
    points,
  }
}

function hasAnySourceRows(params: TransformSeriesParams): boolean {
  return params.primaryResult.rows.length > 0 || (params.comparisonResult?.rows.length ?? 0) > 0
}

function bucketSuffixOf(params: TransformSeriesParams, xCol: string): string {
  const fromPrimary = detectBucketSuffix(params.primaryResult.rows, xCol)
  if (fromPrimary) return fromPrimary
  return params.comparisonResult ? detectBucketSuffix(params.comparisonResult.rows, xCol) : ''
}

function transformSingleSeries(
  params: TransformSeriesParams,
  xCol: string,
  yCol: string,
): TransformedExploreSeries {
  const {
    completePeriodsOnly,
    grain,
    today,
    weekStart = MONDAY,
    gridPlan,
    calculation,
    primaryResult,
  } = params
  const isPaceTail = gridPlan.paceTail
  const requestedGrid = materializePrimaryGrid(gridPlan.primary, primaryResult.rows, xCol, grain, weekStart)
  if (requestedGrid.length === 0 || !hasAnySourceRows(params)) {
    return {
      result: { columns: primaryResult.columns, rows: [] },
      comparisonData: buildEmptyComparisonData(gridPlan),
      rawSeries: calculation?.kind === 'rolling' ? [] : null,
    }
  }
  const compSeries = buildComparisonSeries(params, xCol, yCol)
  const displayGrid = extendPaceGrid(requestedGrid, compSeries?.grid.length ?? 0, grain, isPaceTail)
  const { byDay, rawXByDay } = mapSingleSeriesByDay(primaryResult.rows, xCol, yCol, grain, weekStart)
  const primary = computePrimarySingleValues(
    displayGrid,
    byDay,
    calculation,
    grain,
    gridPlan.primary.kind === 'bounded',
    isPaceTail ? today : null,
    weekStart,
  )
  const aligned = alignPoints(displayGrid, primary.values, compSeries, today, isPaceTail)
  const collected = collectSingleSeriesOutput({
    grid: displayGrid,
    primaryValues: primary.values,
    rawValues: primary.raw,
    aligned,
    columns: primaryResult.columns,
    xCol,
    yCol,
    rawXByDay,
    suffix: bucketSuffixOf(params, xCol),
    dropOpen: completePeriodsOnly,
    grain,
    today,
  })
  return {
    result: { columns: primaryResult.columns, rows: collected.rows },
    comparisonData: finalizeComparisonData(compSeries, collected.points),
    rawSeries: primary.raw ? collected.raw : null,
  }
}

function seriesGroupKey(value: unknown): string {
  return value === null || value === undefined ? 'null:' : `${typeof value}:${String(value)}`
}

function computeSeriesColumnValues(
  requestedGrid: readonly Day[],
  byDay: ReadonlyMap<Day, number | null>,
  calculation: ExploreCalculation,
  grain: Grain,
  bounded: boolean,
  weekStart: Weekday,
): (number | null)[] {
  if (calculation.kind === 'rolling') {
    return computeRollingValues(requestedGrid, byDay, grain, calculation.window, bounded, weekStart).smoothed
  }
  return computeCumulativeValues(requestedGrid, byDay, null)
}

function groupMultiSeriesRows(
  rows: readonly Record<string, unknown>[],
  xCol: string,
  yCols: readonly string[],
  seriesCol: string | null,
  grain: Grain,
  weekStart: Weekday,
): { rawXByDay: Map<Day, unknown>; groups: MultiSeriesGroup[] } {
  const rawXByDay = new Map<Day, unknown>()
  const byKey = new Map<string, MultiSeriesGroup>()
  for (const row of rows) {
    const day = normalizedBucket(row[xCol], grain, weekStart)
    if (day === null) continue
    if (!rawXByDay.has(day)) rawXByDay.set(day, row[xCol])
    const seriesValue = seriesCol !== null ? (row[seriesCol] ?? null) : null
    const key = seriesCol !== null ? seriesGroupKey(seriesValue) : '__single__'
    let group = byKey.get(key)
    if (!group) {
      group = { value: seriesValue, byCol: new Map(yCols.map((col) => [col, new Map<Day, number | null>()])) }
      byKey.set(key, group)
    }
    for (const yCol of yCols) group.byCol.get(yCol)?.set(day, toFiniteNumber(row[yCol]))
  }
  return { rawXByDay, groups: [...byKey.values()] }
}

interface MultiSeriesRowOptions {
  columns: QueryResult['columns']
  xCol: string
  xValue: unknown
  seriesCol: string | null
  seriesValue: unknown
  yCols: readonly string[]
  valuesByCol: ReadonlyMap<string, (number | null)[]>
  index: number
}

function buildMultiSeriesRow(options: MultiSeriesRowOptions): Record<string, unknown> {
  const { columns, xCol, xValue, seriesCol, seriesValue, yCols, valuesByCol, index } = options
  const row: Record<string, unknown> = {}
  for (const column of columns) row[column.name] = null
  row[xCol] = xValue
  if (seriesCol !== null) row[seriesCol] = seriesValue
  for (const yCol of yCols) row[yCol] = valuesByCol.get(yCol)?.[index] ?? null
  return row
}

function weekStartOf(params: TransformSeriesParams): Weekday {
  return params.weekStart ?? MONDAY
}

function transformMultiSeries(
  params: TransformSeriesParams,
  xCol: string,
  yCols: readonly string[],
  seriesCol: string | null,
): TransformedExploreSeries {
  const { completePeriodsOnly, grain, today, gridPlan, calculation, primaryResult } = params
  const weekStart = weekStartOf(params)
  if (calculation === null || primaryResult.rows.length === 0) {
    return { result: primaryResult, comparisonData: null, rawSeries: null }
  }
  const requestedGrid = materializePrimaryGrid(gridPlan.primary, primaryResult.rows, xCol, grain, weekStart)
  if (requestedGrid.length === 0) return { result: primaryResult, comparisonData: null, rawSeries: null }

  const { rawXByDay, groups } = groupMultiSeriesRows(
    primaryResult.rows,
    xCol,
    yCols,
    seriesCol,
    grain,
    weekStart,
  )
  if (requestedGrid.length * groups.length > MAX_BUCKET_COUNT) {
    throw new Error(
      `This calculation spans more than ${MAX_BUCKET_COUNT.toLocaleString('en-US')} rows across buckets and series; pick a coarser grain or shorter period.`,
    )
  }
  const suffix = detectBucketSuffix(primaryResult.rows, xCol)
  const bounded = gridPlan.primary.kind === 'bounded'
  const computedGroups = groups.map((group) => ({
    seriesValue: group.value,
    valuesByCol: new Map(
      yCols.map((yCol) => [
        yCol,
        computeSeriesColumnValues(
          requestedGrid,
          group.byCol.get(yCol) ?? new Map(),
          calculation,
          grain,
          bounded,
          weekStart,
        ),
      ]),
    ),
  }))

  const rows: Record<string, unknown>[] = []
  for (let index = 0; index < requestedGrid.length; index++) {
    const bucket = requestedGrid[index]
    if (!bucket || (completePeriodsOnly && isOpenBucket(bucket, grain, today))) continue
    const xValue = formatBucketValue(bucket, rawXByDay, suffix)
    for (const group of computedGroups) {
      rows.push(
        buildMultiSeriesRow({
          columns: primaryResult.columns,
          xCol,
          xValue,
          seriesCol,
          seriesValue: group.seriesValue,
          yCols,
          valuesByCol: group.valuesByCol,
          index,
        }),
      )
    }
  }
  return { result: { columns: primaryResult.columns, rows }, comparisonData: null, rawSeries: null }
}

export function transformExploreSeries(params: TransformSeriesParams): TransformedExploreSeries {
  const { columns, gridPlan, calculation, primaryResult } = params
  if (gridPlan.comparison === null && calculation === null) {
    return { result: primaryResult, comparisonData: null, rawSeries: null }
  }
  const { xCol, yCols, seriesCol } = columns
  if (!xCol || yCols.length === 0) {
    return { result: primaryResult, comparisonData: null, rawSeries: null }
  }
  const firstY = yCols[0]
  if (seriesCol === null && yCols.length === 1 && firstY !== undefined) {
    return transformSingleSeries(params, xCol, firstY)
  }
  return transformMultiSeries(params, xCol, yCols, seriesCol)
}
