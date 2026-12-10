import type { Day, Weekday } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import type { DashboardRuntime } from './dashboards/dashboard-runtime.ts'
import { maskExploreResult, type ExploreInput, type ExploreResult } from './dashboards/explore-result.ts'
import { buildStandaloneMetricDashboard } from './dashboards/compile/index.ts'
import { resolveWidgetFilterValues, widgetOf } from './dashboards/widget-read.ts'
import { prepareRowsBehind, type ExploreRowsRequest } from './dashboards/rows-behind/index.ts'
import type { Warehouse } from './db/warehouse.ts'
import type { MetricResolutionContext } from './metrics/index.ts'
import type { ModelRuntime } from './models/model-runtime.ts'
import { browseQuery, type BrowseInput, type BrowseResult } from './query/browse.ts'
import { ignoresAllFilters, stripIgnoredFilterValues } from './shared/ignores-filters.ts'
import { maskTextSafe, type MaskSecrets } from './shared/masking.ts'
import type { MetricDef } from './shared/metrics.ts'
import type { DashboardDef, WidgetDef } from './shared/types.ts'

export interface ExploreRowsInput extends ExploreRowsRequest {
  browse?: BrowseInput
}

export type MetricExploreInput = Omit<ExploreInput, 'widgetId'>
export type MetricExploreRowsInput = Omit<ExploreRowsInput, 'widgetId'>

export interface MetricExploreResult extends ExploreResult {
  dashboard: DashboardDef
  widgetDef: WidgetDef
}

const EXPLORE_MASK_FALLBACK = 'Request failed (details hidden because workspace secrets could not be read)'

async function withMaskedErrors<T>(mask: MaskSecrets, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const message = await maskTextSafe(errorMessage(error), mask, EXPLORE_MASK_FALLBACK)
    throw new Error(message, { cause: error })
  }
}

export async function runExploreWidget(
  dashboards: DashboardRuntime,
  dashboard: DashboardDef,
  input: ExploreInput,
  mask: MaskSecrets,
): Promise<ExploreResult> {
  const widget = widgetOf(dashboard, input.widgetId)
  const explored = await withMaskedErrors(mask, () => dashboards.exploreWidget(dashboard, widget, input))
  return maskExploreResult(explored, mask)
}

export async function runExploreRows(
  db: Warehouse,
  models: ModelRuntime,
  dashboards: DashboardRuntime,
  dashboard: DashboardDef,
  today: Day,
  input: ExploreRowsInput,
  mask: MaskSecrets,
  weekStart?: Weekday,
): Promise<BrowseResult> {
  const widget = widgetOf(dashboard, input.widgetId)
  const settled = models.settledStateWhenBusy()
  if (settled === null) await models.buildModels()
  const metrics = await dashboards.metricContextForWidget(widget)
  const values = ignoresAllFilters(widget.ignoresFilters)
    ? {}
    : await resolveWidgetFilterValues(
        dashboard,
        stripIgnoredFilterValues(widget.ignoresFilters, input.filters ?? {}),
        mask,
      )
  return withMaskedErrors(mask, async () => {
    const prepared = await prepareRowsBehind(db, dashboard, widget, values, today, input, metrics, weekStart)
    return dashboards.browseRowsBehind(
      { sql: prepared.sql, params: prepared.params, browse: input.browse },
      today,
      () => browseQuery(db, prepared, input.browse),
      weekStart,
      settled?.revisions,
    )
  })
}

function collectStandaloneMetaTexts(dashboard: DashboardDef, widget: WidgetDef): string[] {
  const texts = [dashboard.title, widget.title]
  if (dashboard.description !== undefined) texts.push(dashboard.description)
  if (widget.description !== undefined) texts.push(widget.description)
  for (const filter of dashboard.filters ?? []) texts.push(filter.label)
  return texts
}

async function maskStandaloneExploreMeta(
  dashboard: DashboardDef,
  widget: WidgetDef,
  mask: MaskSecrets,
): Promise<{ dashboard: DashboardDef; widgetDef: WidgetDef }> {
  const masked = await mask(collectStandaloneMetaTexts(dashboard, widget))
  let index = 0
  const take = () => masked[index++] ?? ''
  const dashTitle = take()
  const widgetTitle = take()
  const dashDesc = dashboard.description !== undefined ? take() : undefined
  const widgetDesc = widget.description !== undefined ? take() : undefined
  const filters = dashboard.filters?.map((filter) => ({ ...filter, label: take() }))
  const widgetDef: WidgetDef = {
    ...widget,
    title: widgetTitle,
    ...(widgetDesc !== undefined ? { description: widgetDesc } : {}),
  }
  const maskedDashboard: DashboardDef = {
    ...dashboard,
    title: dashTitle,
    ...(dashDesc !== undefined ? { description: dashDesc } : {}),
    ...(filters !== undefined ? { filters } : {}),
    blocks: [widgetDef],
  }
  return { dashboard: maskedDashboard, widgetDef }
}

export async function runExploreMetric(
  dashboards: DashboardRuntime,
  metric: MetricDef,
  input: MetricExploreInput,
  mask: MaskSecrets,
  providedMetrics?: MetricResolutionContext,
): Promise<MetricExploreResult> {
  const metrics = providedMetrics ?? (await dashboards.metricContext())
  const { dashboard, widget, leafTables } = await withMaskedErrors(mask, async () =>
    buildStandaloneMetricDashboard(metric, metrics),
  )
  const [explored, hydratedDashboard] = await Promise.all([
    withMaskedErrors(mask, () =>
      dashboards.exploreWidget(dashboard, widget, { ...input, widgetId: widget.id }, metrics),
    ),
    dashboards.standaloneFilterOptions(dashboard, leafTables),
  ])
  const [masked, maskedMeta] = await Promise.all([
    maskExploreResult(explored, mask),
    maskStandaloneExploreMeta(hydratedDashboard, widget, mask),
  ])
  return { ...masked, dashboard: maskedMeta.dashboard, widgetDef: maskedMeta.widgetDef }
}

export async function runExploreMetricRows(
  db: Warehouse,
  models: ModelRuntime,
  dashboards: DashboardRuntime,
  metric: MetricDef,
  today: Day,
  input: MetricExploreRowsInput,
  mask: MaskSecrets,
  providedMetrics?: MetricResolutionContext,
  weekStart?: Weekday,
): Promise<BrowseResult> {
  const settled = models.settledStateWhenBusy()
  if (settled === null) await models.buildModels()
  const metrics = providedMetrics ?? (await dashboards.metricContext())
  return withMaskedErrors(mask, async () => {
    const { dashboard, widget } = buildStandaloneMetricDashboard(metric, metrics)
    const values = await resolveWidgetFilterValues(dashboard, input.filters ?? {}, mask)
    const prepared = await prepareRowsBehind(
      db,
      dashboard,
      widget,
      values,
      today,
      { ...input, widgetId: widget.id },
      metrics,
      weekStart,
    )
    return dashboards.browseRowsBehind(
      { sql: prepared.sql, params: prepared.params, browse: input.browse },
      today,
      () => browseQuery(db, prepared, input.browse),
      weekStart,
      settled?.revisions,
    )
  })
}
