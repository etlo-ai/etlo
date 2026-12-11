import type { Day, Weekday } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import { hashKey, type Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { RunClock } from '../shared/clock.ts'
import { DASHBOARD_QUERY_CONCURRENCY, mapBounded } from '../shared/concurrency.ts'
import {
  hasIgnoredFilters,
  ignoresAllFilters,
  ignoresFiltersProblem,
  isFilterIgnored,
  normalizeIgnoresFilters,
} from '../shared/ignores-filters.ts'
import {
  MAX_DESCRIPTION,
  type BlockDef,
  type DashboardDef,
  type DashboardFilter,
  type QueryResult,
  type WidgetDef,
} from '../shared/types.ts'
import type { WidgetMetricDetails } from '../shared/metrics.ts'
import { selectCompiled, type MetricResolutionContext } from '../metrics/index.ts'
import {
  compileAnyWidget,
  compileWidgetCut,
  effectiveWidget,
  resolveWidget,
  widgetCacheSnapshots,
  widgetDependencies,
  widgetDisplay,
  widgetFilterRefsOnDefaults,
  widgetMetricDetails,
  type ResolvedWidget,
} from './compile/index.ts'
import { postCheckDeclarations, preCheckDeclarations } from './explore-validate.ts'
import { validateFilterOptions } from './filter-options.ts'
import { filterDefinitionProblems, grainChoice, type CompiledQuery, type FilterValues } from './filters.ts'
import { isWidget, queryBlocks } from './layout.ts'
import { colorProblem, completePeriodsProblem, widgetProblem } from './widget-validation.ts'
import {
  dashboardScope,
  failedWidget,
  MAX_WIDGET_ROWS,
  type CheckedWidget,
  type KeyedWidget,
  type WidgetCache,
  type WidgetDefinition,
  type WidgetResult,
  type WidgetScope,
} from './widgets.ts'

function attachMetricMeta(
  result: WidgetResult,
  resolved: ResolvedWidget,
  metricDetails: WidgetMetricDetails | null,
): WidgetResult {
  const display = widgetDisplay(resolved)
  if (!display) return result
  return {
    ...result,
    resolved: display,
    ...(metricDetails ? { metricInfo: metricDetails } : {}),
  }
}

export function compileWidget(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
  values: FilterValues,
  today: Day,
  metrics?: MetricResolutionContext,
  weekStart?: Weekday,
): CompiledQuery {
  return compileAnyWidget(widget, filters, values, today, { metrics, weekStart }).query
}

function compiledOnDefaults(resolved: ResolvedWidget, today: Day, weekStart?: Weekday) {
  try {
    return compileWidgetCut(resolved, {}, today, weekStart !== undefined ? { weekStart } : undefined)
  } catch {
    return null
  }
}

function widgetDefinition(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
  query: CompiledQuery,
  today: Day,
  resolved: ResolvedWidget,
): WidgetDefinition {
  const read = hasIgnoredFilters(widget.ignoresFilters)
    ? widgetFilterRefsOnDefaults(resolved, today)
    : query.filters
  const {
    sql,
    metric,
    metrics: widgetMetrics,
    period,
    grain,
    filterMap,
    rows,
    breakdowns,
    breakdown,
    ignoresFilters,
    completePeriodsOnly,
    x,
    y,
    limit,
  } = widget
  const followedBy = (grainFilter: DashboardFilter) => {
    try {
      const choice = grainChoice(grainFilter, filters ?? [], grainFilter.default ?? null)
      return choice.kind === 'auto' ? (choice.follows?.id ?? null) : null
    } catch {
      return null
    }
  }
  const snapshots = widgetCacheSnapshots(resolved)
  return {
    definition: hashKey([
      sql,
      metric,
      widgetMetrics,
      period,
      grain,
      filterMap,
      rows,
      breakdowns,
      breakdown,
      normalizeIgnoresFilters(ignoresFilters),
      completePeriodsOnly === true,
      x,
      y,
      limit,
    ]),
    filterDefinitions: hashKey(
      (filters ?? [])
        .filter((filter) => read.includes(filter.id))
        .toSorted((a, b) => a.id.localeCompare(b.id))
        .map((filter) => [
          filter.id,
          filter.type,
          filter.default ?? null,
          filter.multiple === true,
          filter.type === 'grain' ? followedBy(filter) : null,
        ]),
    ),
    filterBounds: new Map(
      [...query.boundsByPlaceholder].map(([placeholder, bound]) => [placeholder, JSON.stringify(bound)]),
    ),
    ...(snapshots
      ? {
          metricSnapshots: snapshots.metricSnapshots,
          modelMetadataSnapshots: snapshots.modelMetadataSnapshots,
        }
      : {}),
  }
}

function hasFilterDefault(filters: DashboardDef['filters'], key: string): boolean {
  const def = filters?.find((filter) => filter.id === key)
  return def !== undefined && 'default' in def && def.default !== undefined
}

function valuesMayAffectWidget(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
  values: FilterValues,
  query: CompiledQuery,
): boolean {
  if (ignoresAllFilters(widget.ignoresFilters)) return false
  for (const key of Object.keys(values)) {
    if (isFilterIgnored(widget.ignoresFilters, key)) continue
    if (query.grainFilter === key || query.filters.includes(key) || hasFilterDefault(filters, key)) {
      return true
    }
  }
  return false
}

export function compileForCache(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
  values: FilterValues,
  today: Day,
  metrics?: MetricResolutionContext,
  weekStart?: Weekday,
) {
  const resolution = resolveWidget(widget, filters, metrics)
  if (!resolution.ok) throw new Error(resolution.error)
  const resolved = resolution.widget
  const query = compileWidgetCut(resolved, values, today, weekStart !== undefined ? { weekStart } : undefined)
  const metricDetails = widgetMetricDetails(resolved, query)
  const mayDiffer = valuesMayAffectWidget(widget, filters, values, query)
  const defaults = !mayDiffer ? query : compiledOnDefaults(resolved, today, weekStart)
  const isDefault =
    !mayDiffer ||
    (defaults !== null && query.sql === defaults.sql && hashKey(query.params) === hashKey(defaults.params))
  const variant = isDefault ? null : hashKey([query.sql, query.params]).slice(0, 16)
  return { query, variant, resolved, metricDetails }
}

export async function cachedWidgets(
  cache: Pick<WidgetCache, 'prepareWidget'>,
  revisions: ReadonlyMap<string, number>,
  clock: RunClock,
  dashboard: DashboardDef,
  values: FilterValues = {},
  scope: WidgetScope = dashboardScope(dashboard.id),
  metrics?: MetricResolutionContext,
): Promise<WidgetResult[] | null> {
  const blocks = queryBlocks(dashboard)
  const hits = await Promise.all(
    blocks.map(async (widget) => {
      const moment = clock()
      let compiled
      try {
        compiled = compileForCache(widget, dashboard.filters, values, moment.today, metrics, moment.weekStart)
      } catch (error) {
        return failedWidget(widget, errorMessage(error))
      }
      const prepared = await cache.prepareWidget({
        scope,
        widget: effectiveWidget(compiled.resolved),
        query: compiled.query,
        variant: compiled.variant,
        revisions,
        moment,
        dependencies: widgetDependencies(compiled.resolved),
      })
      const hit = await prepared.cached()
      if (!hit) return null
      return attachMetricMeta(hit, compiled.resolved, compiled.metricDetails)
    }),
  )
  return hits.some((item) => item === null) ? null : (hits as WidgetResult[])
}

export async function computeWidgets(
  cache: Pick<WidgetCache, 'runWidget'>,
  revisionSource: Pick<Revisions, 'all'>,
  clock: RunClock,
  dashboard: DashboardDef,
  values: FilterValues = {},
  scope: WidgetScope = dashboardScope(dashboard.id),
  metrics?: MetricResolutionContext,
): Promise<WidgetResult[]> {
  const revisions = await revisionSource.all()
  return mapBounded(queryBlocks(dashboard), DASHBOARD_QUERY_CONCURRENCY, async (widget) => {
    const moment = clock()
    try {
      const compiled = compileForCache(
        widget,
        dashboard.filters,
        values,
        moment.today,
        metrics,
        moment.weekStart,
      )
      const keyed = await cache.runWidget({
        scope,
        widget: effectiveWidget(compiled.resolved),
        query: compiled.query,
        variant: compiled.variant,
        revisions,
        moment,
        dependencies: widgetDependencies(compiled.resolved),
      })
      return attachMetricMeta(keyed.widget, compiled.resolved, compiled.metricDetails)
    } catch (error) {
      return failedWidget(widget, errorMessage(error))
    }
  })
}

export async function computeKeyedWidgets(
  cache: Pick<WidgetCache, 'runWidget'>,
  revisionSource: Pick<Revisions, 'all'>,
  clock: RunClock,
  dashboard: DashboardDef,
  values: FilterValues = {},
  scope: WidgetScope = dashboardScope(dashboard.id),
  metrics?: MetricResolutionContext,
  onlyWidgetIds?: ReadonlySet<string>,
): Promise<KeyedWidget[]> {
  const revisions = await revisionSource.all()
  const blocks =
    onlyWidgetIds === undefined
      ? queryBlocks(dashboard)
      : queryBlocks(dashboard).filter((widget) => onlyWidgetIds.has(widget.id))
  return mapBounded(blocks, DASHBOARD_QUERY_CONCURRENCY, async (widget) => {
    const moment = clock()
    try {
      const compiled = compileForCache(
        widget,
        dashboard.filters,
        values,
        moment.today,
        metrics,
        moment.weekStart,
      )
      const keyed = await cache.runWidget({
        scope,
        widget: effectiveWidget(compiled.resolved),
        query: compiled.query,
        variant: compiled.variant,
        revisions,
        moment,
        dependencies: widgetDependencies(compiled.resolved),
      })
      const definition = widgetDefinition(
        widget,
        dashboard.filters,
        compiled.query,
        moment.today,
        compiled.resolved,
      )
      return {
        widget: attachMetricMeta(keyed.widget, compiled.resolved, compiled.metricDetails),
        key: { kind: 'compiled', keyedWith: revisions, ...definition, ...keyed.reading },
      }
    } catch (error) {
      return { widget: failedWidget(widget, errorMessage(error)), key: { kind: 'not-compiled' } }
    }
  })
}

async function emptyFiltersProblem(
  db: Warehouse,
  resolved: ResolvedWidget,
  withDefaults: CompiledQuery,
  today: Day,
): Promise<string | null> {
  if (withDefaults.filters.length === 0) return null
  const empty = compileWidgetCut(
    resolved,
    Object.fromEntries(withDefaults.filters.map((id) => [id, null])),
    today,
  )
  if (empty.sql === withDefaults.sql) return null
  try {
    return widgetProblem(effectiveWidget(resolved), await selectCompiled(db, empty, MAX_WIDGET_ROWS))
  } catch (error) {
    return `With optional filters empty: ${(error as Error).message}`
  }
}

interface DashboardProblem {
  widget?: string
  filter?: string
  error: string
}

export type DashboardCheck =
  | { ok: false; errors: DashboardProblem[] }
  | { ok: true; widgets: WidgetResult[]; cacheResults: () => Promise<void> }

export interface DashboardCheckContext {
  db: Warehouse
  cache: Pick<WidgetCache, 'checkWidget'>
  revisions: Pick<Revisions, 'all'>
  clock: RunClock
  metrics?: MetricResolutionContext
}

export interface CheckDashboardOptions {
  readonly scope?: WidgetScope
  readonly only?: readonly string[]
}

async function validateCheckedWidget(
  context: DashboardCheckContext,
  resolved: ResolvedWidget,
  withDefaults: CompiledQuery,
  selected: QueryResult,
  preRows: Extract<Awaited<ReturnType<typeof preCheckDeclarations>>, { error: null }>['rows'],
  today: Day,
): Promise<string | null> {
  const effective = effectiveWidget(resolved)
  const shapeProblem = widgetProblem(effective, selected)
  if (shapeProblem) return shapeProblem
  const emptyProblem = await emptyFiltersProblem(context.db, resolved, withDefaults, today)
  if (emptyProblem) return emptyProblem
  return postCheckDeclarations(context.db, resolved, withDefaults, selected, preRows, today)
}

async function checkWidget(
  context: DashboardCheckContext,
  dashboard: DashboardDef,
  widget: WidgetDef,
  revisions: Map<string, number>,
  scope: WidgetScope,
): Promise<CheckedWidget> {
  const ignoreProblem = ignoresFiltersProblem(widget, dashboard.filters)
  if (ignoreProblem) return { ok: false, error: ignoreProblem }
  try {
    const moment = context.clock()
    const compiled = compileAnyWidget(widget, dashboard.filters, {}, moment.today, {
      metrics: context.metrics,
    })
    const effective = effectiveWidget(compiled.resolved)
    const withDefaults = compiled.query
    const pre = await preCheckDeclarations(context.db, compiled.resolved, moment.today)
    if (pre.error !== null) return { ok: false, error: pre.error }
    const grainProblem = completePeriodsProblem(effective, withDefaults.grain)
    if (grainProblem) return { ok: false, error: grainProblem }
    const outcome = await context.cache.checkWidget({
      scope,
      widget: effective,
      query: withDefaults,
      revisions,
      moment,
      dependencies: widgetDependencies(compiled.resolved),
      validate: (selected) =>
        validateCheckedWidget(context, compiled.resolved, withDefaults, selected, pre.rows, moment.today),
    })
    if (!outcome.ok) return outcome
    return {
      ...outcome,
      widget: attachMetricMeta(outcome.widget, compiled.resolved, compiled.metricDetails),
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

function seriesColorsProblems(seriesColors: Record<string, string> | undefined): string[] {
  if (!seriesColors) return []
  const problems: string[] = []
  for (const [key, value] of Object.entries(seriesColors)) {
    const problem = colorProblem(`seriesColors.${key}`, value)
    if (problem) problems.push(problem)
  }
  return problems
}

async function headerProblems(db: Warehouse, dashboard: DashboardDef, checkOptions: boolean, today: Day) {
  const errors: DashboardProblem[] = []
  for (const error of [
    titleProblem(dashboard.title),
    descriptionProblem(dashboard.description),
    ...seriesColorsProblems(dashboard.seriesColors),
  ]) {
    if (error) errors.push({ error })
  }
  const filterProblems = filterDefinitionProblems(dashboard.filters)
  for (const error of filterProblems) errors.push({ error })
  if (filterProblems.length === 0 && checkOptions) {
    const sqlFilters = (dashboard.filters ?? []).filter(
      (filter): filter is typeof filter & { options: string } => typeof filter.options === 'string',
    )
    const checked = await Promise.all(
      sqlFilters.map(async (filter) => ({
        id: filter.id,
        error: await validateFilterOptions(db, filter.options, dashboard.filters, today),
      })),
    )
    for (const { id, error } of checked) {
      if (error) errors.push({ filter: id, error: `Options query: ${error}` })
    }
  }
  return { errors, hasFilterProblems: filterProblems.length > 0 }
}

function recordBlockStructureProblems(block: BlockDef, ids: Set<string>, errors: DashboardProblem[]) {
  if (ids.has(block.id)) {
    errors.push({ widget: block.id, error: 'Duplicate block id; give every block its own id' })
  }
  ids.add(block.id)
  if (!isWidget(block) && block.markdown.trim() === '') {
    errors.push({ widget: block.id, error: 'Text block has no markdown' })
  }
}

function isIncludedWidget(block: BlockDef, only: readonly string[] | undefined): block is WidgetDef {
  return isWidget(block) && (only === undefined || only.includes(block.id))
}

function collectBlockChecks(
  blocks: readonly BlockDef[],
  only: readonly string[] | undefined,
  includeWidgets: boolean,
  errors: DashboardProblem[],
) {
  const ids = new Set<string>()
  const toCheck: WidgetDef[] = []
  for (const block of blocks) {
    recordBlockStructureProblems(block, ids, errors)
    if (includeWidgets && isIncludedWidget(block, only)) toCheck.push(block)
  }
  return toCheck
}

export async function checkDashboard(
  context: DashboardCheckContext,
  dashboard: DashboardDef,
  options: CheckDashboardOptions = {},
): Promise<DashboardCheck> {
  const scope = options.scope ?? dashboardScope(dashboard.id)
  const { only } = options
  const { errors, hasFilterProblems } = await headerProblems(
    context.db,
    dashboard,
    only === undefined,
    context.clock().today,
  )
  const revisions = hasFilterProblems ? null : await context.revisions.all()
  const toCheck = collectBlockChecks(dashboard.blocks, only, revisions !== null, errors)
  const checked = revisions
    ? await mapBounded(toCheck, DASHBOARD_QUERY_CONCURRENCY, async (block) => ({
        id: block.id,
        outcome: await checkWidget(context, dashboard, block, revisions, scope),
      }))
    : []
  const widgets: WidgetResult[] = []
  const commits: (() => Promise<void>)[] = []
  for (const { id, outcome } of checked) {
    if (!outcome.ok) {
      errors.push({ widget: id, error: outcome.error })
    } else {
      widgets.push(outcome.widget)
      commits.push(outcome.commitCache)
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    widgets,
    cacheResults: async () => {
      await Promise.all(commits.map((commit) => commit()))
    },
  }
}

export function titleProblem(title: string) {
  const trimmed = title.trim()
  if (trimmed === '') return 'A dashboard needs a title; type one'
  if (/[\r\n]/.test(trimmed)) return 'A dashboard title is one line; remove the line breaks'
  return null
}

function descriptionProblem(description: string | undefined) {
  if (description === undefined || description.length <= MAX_DESCRIPTION) return null
  return `A dashboard description is at most ${MAX_DESCRIPTION} characters (this one has ${description.length}); shorten it to a sentence or two`
}
