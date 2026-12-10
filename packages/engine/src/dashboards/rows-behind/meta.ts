import type { ComparisonKind, Day } from '@etlo/calendar'
import { stripTrailingSemicolons } from '../../db/sql.ts'
import type { Warehouse } from '../../db/warehouse.ts'
import type { MetricResolutionContext } from '../../metrics/index.ts'
import type { DashboardDef, QueryResult, WidgetDef } from '../../shared/types.ts'
import {
  compileResolvedRows,
  compileWidgetCut,
  effectiveWidget,
  resolveWidget,
  widgetRowSource,
  type ResolvedWidget,
} from '../compile/index.ts'
import type { CompiledQuery, FilterValues } from '../filters.ts'
import { queryBlocks } from '../layout.ts'
import type { WidgetResult } from '../widgets.ts'
import { sqlComparisonRowsBehind } from './comparison.ts'
import {
  buildProbe,
  checkTargetFromMapping,
  narrowableFromMapping,
  resolvePointMapping,
  sqlColumnResolver,
} from './mapping.ts'
import { compileMetricNarrowings, metricMetaResolver, prepareSqlSource } from './row-source.ts'
import { inspectRowColumns } from './schema.ts'
import {
  EMPTY_NARROWABLE,
  type CompiledNarrowings,
  type ExploreNarrowing,
  type ExploreRowsLeg,
  type ExploreRowsMeta,
  type FirstPointProbe,
  type NarrowablePointParts,
  type RowsTargetCheck,
} from './schemas.ts'

export interface CompileNarrowingsOptions {
  db: Warehouse
  resolved: ResolvedWidget
  values: FilterValues
  today: Day
  narrowings: readonly ExploreNarrowing[] | undefined
  revisions?: ReadonlyMap<string, number>
}

export interface CompiledRowsNarrowings {
  rowsColumns: QueryResult['columns'] | null
  narrowed: CompiledNarrowings
}

export interface NarrowableOptions {
  resolved: ResolvedWidget
  query: CompiledQuery
  result: QueryResult | null
  rowsColumns: QueryResult['columns'] | null
  values?: FilterValues
  today?: Day
  kpiComparison?: ComparisonKind | null
}

export interface RowsMetaOptions {
  resolved: ResolvedWidget
  query: CompiledQuery
  result: QueryResult | null
  rowsColumns: QueryResult['columns'] | null
  values: FilterValues
  today: Day
}

const EMPTY_COMPILED_NARROWINGS: CompiledNarrowings = {
  narrowings: [],
  where: undefined,
  params: {},
}

export async function compileNarrowings(options: CompileNarrowingsOptions): Promise<CompiledRowsNarrowings> {
  const { db, resolved, values, today, narrowings, revisions } = options
  const source = widgetRowSource(resolved)
  if (source.kind === 'metric') {
    return { rowsColumns: null, narrowed: compileMetricNarrowings(narrowings, source) }
  }
  if (source.kind === 'none') {
    if (narrowings && narrowings.length > 0) {
      throw new Error('This widget does not state its rows, so it cannot be narrowed')
    }
    return { rowsColumns: null, narrowed: EMPTY_COMPILED_NARROWINGS }
  }
  const scope =
    revisions !== undefined ? { kind: 'revisions' as const, revisions } : { kind: 'none' as const }
  const prepared = await prepareSqlSource(db, resolved, values, today, narrowings, scope)
  return { rowsColumns: prepared.columns, narrowed: prepared.narrowed }
}

export function rowsLegsOf(resolved: ResolvedWidget): ExploreRowsLeg[] {
  const source = widgetRowSource(resolved)
  if (source.kind !== 'metric' || source.mode === 'single-model') return []
  return source.leaves.map((leaf) => ({
    id: leaf.metric.id,
    label: leaf.metric.label,
    model: leaf.metric.model,
  }))
}

function resolveSqlKpiComparison(options: NarrowableOptions): ComparisonKind | null {
  if (options.kpiComparison !== undefined) return options.kpiComparison
  if (options.values === undefined || options.today === undefined) return null
  const behind = sqlComparisonRowsBehind(options.resolved, options.values, options.today, 0)
  return behind.kind === 'rows' ? behind.relation.kind : null
}

export function narrowable(options: NarrowableOptions): NarrowablePointParts {
  const { resolved, query, result, rowsColumns } = options
  const source = widgetRowSource(resolved)
  const widget = effectiveWidget(resolved)
  if (source.kind === 'none') return EMPTY_NARROWABLE
  if (source.kind === 'metric') {
    const mapping = resolvePointMapping(widget, query, metricMetaResolver(source), result)
    return narrowableFromMapping(mapping, result, query.comparison?.kind ?? null)
  }
  if (rowsColumns === null) return EMPTY_NARROWABLE
  const mapping = resolvePointMapping(widget, query, sqlColumnResolver(rowsColumns), result)
  return narrowableFromMapping(mapping, result, resolveSqlKpiComparison(options))
}

export function rowsMeta(options: RowsMetaOptions): ExploreRowsMeta {
  const { resolved, rowsColumns } = options
  const source = widgetRowSource(resolved)
  if (source.kind === 'none') {
    return { hasRows: false, rowsColumns: [], rowsLegs: [], narrowable: EMPTY_NARROWABLE }
  }
  if (source.kind === 'metric') {
    return {
      hasRows: source.leaves.length > 0,
      rowsColumns: [...source.narrowableColumns],
      rowsLegs: rowsLegsOf(resolved),
      narrowable: narrowable(options),
    }
  }
  return {
    hasRows: true,
    rowsColumns: rowsColumns ? rowsColumns.map((column) => column.name) : [],
    rowsLegs: [],
    narrowable: narrowable(options),
  }
}

export async function pointsHaveRows(
  db: Warehouse,
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  computed: WidgetResult,
  fingerprints: ReadonlyMap<string, string>,
): Promise<boolean> {
  if (computed.result === null) return false
  const source = widgetRowSource(resolved)
  if (source.kind === 'none') return false
  try {
    const query = compileWidgetCut(resolved, values, today)
    if (source.kind === 'metric') {
      return narrowable({ resolved, query, result: computed.result, rowsColumns: null }).rowsBehind
    }
    const compiledRows = compileResolvedRows(resolved, values, today, 0)
    if (compiledRows === null) return false
    const rowsColumns = await inspectRowColumns(
      db,
      { kind: 'sql', sql: compiledRows.sql, params: compiledRows.params },
      { kind: 'fingerprints', fingerprints },
    )
    return narrowable({ resolved, query, result: computed.result, rowsColumns, kpiComparison: null })
      .rowsBehind
  } catch {
    return false
  }
}

async function widgetHasRows(
  db: Warehouse,
  dashboard: DashboardDef,
  widget: WidgetDef | undefined,
  values: FilterValues,
  today: Day,
  computed: WidgetResult,
  fingerprints: ReadonlyMap<string, string>,
  metrics?: MetricResolutionContext,
): Promise<boolean> {
  if (!widget || computed.result === null) return false
  const resolution = resolveWidget(widget, dashboard.filters, metrics)
  if (!resolution.ok) return false
  return pointsHaveRows(db, resolution.widget, values, today, computed, fingerprints)
}

export async function withRowsBehind(
  db: Warehouse,
  dashboard: DashboardDef,
  values: FilterValues,
  today: Day,
  results: readonly WidgetResult[],
  fingerprints: ReadonlyMap<string, string>,
  metrics?: MetricResolutionContext,
): Promise<WidgetResult[]> {
  const widgets = new Map(queryBlocks(dashboard).map((widget) => [widget.id, widget]))
  return Promise.all(
    results.map(async (computed) => ({
      ...computed,
      rowsBehind: await widgetHasRows(
        db,
        dashboard,
        widgets.get(computed.id),
        values,
        today,
        computed,
        fingerprints,
        metrics,
      ),
    })),
  )
}

export function checkRowsTargets(
  resolved: ResolvedWidget,
  query: CompiledQuery,
  rowsColumns: QueryResult['columns'],
): RowsTargetCheck {
  const source = widgetRowSource(resolved)
  if (source.kind !== 'sql') return { kind: 'ok' }
  const mapping = resolvePointMapping(effectiveWidget(resolved), query, sqlColumnResolver(rowsColumns), null)
  return checkTargetFromMapping(mapping)
}

export async function probeFirstPoint(
  db: Warehouse,
  resolved: ResolvedWidget,
  query: CompiledQuery,
  result: QueryResult,
  today: Day,
  rowsColumns: QueryResult['columns'],
): Promise<FirstPointProbe> {
  const compiledRows = compileResolvedRows(resolved, {}, today, 0)
  if (compiledRows === null) return { kind: 'skipped' }
  const built = buildProbe(effectiveWidget(resolved), query, compiledRows.params, rowsColumns, result)
  if (built === null) return { kind: 'skipped' }
  const cleanRows = stripTrailingSemicolons(compiledRows.sql).trim()
  const where = built.predicates.length > 0 ? ` WHERE ${built.predicates.join(' AND ')}` : ''
  const probeSql = `WITH rows AS (\n${cleanRows}\n)\nSELECT 1 AS ok FROM rows${where} LIMIT 1`
  const pointLabel = built.description.length > 0 ? built.description.join(', ') : 'first point'
  try {
    const probe = await db.select(probeSql, 1, built.params)
    return probe.rows.length > 0 ? { kind: 'matched' } : { kind: 'no-rows', pointLabel }
  } catch (error) {
    return { kind: 'failed', pointLabel, message: (error as Error).message }
  }
}
