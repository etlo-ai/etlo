import type { Day, Timezone, Weekday } from '@etlo/calendar'
import type { MaskSecrets } from '../shared/masking.ts'
import { inlineMaskedParams } from '../shared/query-params.ts'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import { compileWidget } from './dashboards.ts'
import { type FilterValues, normalizeFilterValues, readFilterValues } from './filters.ts'
import { queryBlocks } from './layout.ts'
import { maskedErrors, maskedProblems } from './masked-errors.ts'
import type { MetricResolutionContext } from '../metrics/index.ts'
import type { WidgetResult } from './widgets.ts'

export interface WidgetReadBuilder {
  metricContextForWidget(widget: WidgetDef): Promise<MetricResolutionContext | undefined>
  readDashboard(dashboard: DashboardDef, values?: FilterValues): Promise<WidgetResult[]>
}

export function widgetOf(dashboard: DashboardDef, widgetId: string) {
  const widgets = queryBlocks(dashboard)
  const widget = widgets.find((candidate) => candidate.id === widgetId)
  if (widget) return widget
  const ids = widgets.map((candidate) => candidate.id)
  const known = ids.length > 0 ? `: ${ids.join(', ')}` : ''
  throw new Error(`Unknown widget "${widgetId}"; pick a widget of this dashboard${known}`)
}

function assertKnownFilters(dashboard: DashboardDef, values: FilterValues) {
  const ids = new Set((dashboard.filters ?? []).map((filter) => filter.id))
  const unknown = Object.keys(values).filter((id) => !ids.has(id))
  if (unknown.length === 0) return
  const known = ids.size > 0 ? [...ids].join(', ') : 'none'
  throw new Error(`Unknown filter ${unknown.join(', ')}; this dashboard's filters are ${known}`)
}

export async function resolveWidgetFilterValues(
  dashboard: DashboardDef,
  given: FilterValues,
  mask: MaskSecrets,
) {
  assertKnownFilters(dashboard, given)
  const { values, problems } = readFilterValues(dashboard.filters ?? [], given)
  const masked = await maskedProblems(problems, mask)
  if (Object.keys(masked).length > 0) {
    const listed = Object.entries(masked).map(([filter, problem]) => `${filter}: ${problem}`)
    throw new Error(`Filter values this dashboard can't use: ${listed.join('; ')}`)
  }
  return values
}

export async function compiledWidgetSql(
  dashboard: DashboardDef,
  widgetId: string,
  values: FilterValues | undefined,
  today: Day,
  mask: MaskSecrets,
  metrics?: MetricResolutionContext,
  weekStart?: Weekday,
) {
  if (widgetId === '') {
    const ids = queryBlocks(dashboard).map((candidate) => candidate.id)
    const known = ids.length > 0 ? `: ${ids.join(', ')}` : ''
    throw new Error(`Add ?widget=<id> to the URL; this dashboard's widgets are${known}`)
  }
  const widget = widgetOf(dashboard, widgetId)
  const normalized = normalizeFilterValues(dashboard.filters ?? [], values)
  const compiled = compileWidget(widget, dashboard.filters, normalized, today, metrics, weekStart)
  const sql = await inlineMaskedParams(compiled.sql, compiled.params, mask)
  return { sql, filters: compiled.filters }
}

export async function readSingleWidget(
  builder: WidgetReadBuilder,
  dashboard: DashboardDef,
  widgetId: string,
  given: FilterValues,
  today: Day,
  timezone: Timezone,
  mask: MaskSecrets,
  weekStart?: Weekday,
) {
  const widget = widgetOf(dashboard, widgetId)
  const values = await resolveWidgetFilterValues(dashboard, given, mask)
  const metrics = await builder.metricContextForWidget(widget)
  const compiled = compileWidget(widget, dashboard.filters, values, today, metrics, weekStart)
  const [result] = await builder.readDashboard({ ...dashboard, blocks: [widget] }, values)
  if (!result) throw new Error(`Widget "${widgetId}" returned no result`)
  const [read] = await maskedErrors([result], mask)
  const sql = await inlineMaskedParams(compiled.sql, compiled.params, mask)
  return { dashboard, widget, read: read ?? result, sql, timezone }
}
