import { errorMessage } from '@etlo/connector-sdk'
import { liveValuesIn, liveValueState } from '@etlo/live-value'
import type { FilterValues } from '../../src/dashboards/filters.ts'
import { isText, queryBlocks } from '../../src/dashboards/layout.ts'
import { qualified } from '../../src/db/sql.ts'
import type { Engine } from '../../src/engine.ts'
import type { UnreadableMetric } from '../../src/shared/metrics.ts'
import type { DashboardDef } from '../../src/shared/types.ts'
import type { WidgetResult } from '../../src/dashboards/widgets.ts'
import { duckdbOf, owner, workspaceOf } from '../../src/testing/harness.ts'
import type { ProjectContext } from '../../src/workspace/project-context.ts'
import type { DashboardOutcome, MetricOutcome, ModelOutcome } from './scenario.ts'

async function rowCountOf(engine: Engine, name: string): Promise<number | null> {
  try {
    const result = await duckdbOf(engine).select(
      `select count(*)::int as n from ${qualified('models', name)}`,
      1,
    )
    const raw = result.rows[0]?.n
    return typeof raw === 'number' ? raw : null
  } catch {
    return null
  }
}

export async function modelsOf(engine: Engine): Promise<ModelOutcome[]> {
  const [overview, checksList, modelDefs, tables] = await Promise.all([
    engine.overview(owner),
    engine.allModelChecks(owner),
    workspaceOf(engine).models(),
    duckdbOf(engine).tables(),
  ])
  const checksByName = new Map(checksList.map((detail) => [detail.model, detail]))
  const sqlByName = new Map(modelDefs.map((model) => [model.name, model.sql]))
  const colsByTable = new Map(
    tables.map((table) => [`${table.schema}.${table.table}`, table.columns.map((column) => column.name)]),
  )
  return Promise.all(
    overview.models.map(async (status) => {
      const tableKey = `models.${status.name}`
      const detail = checksByName.get(status.name)
      const columns = colsByTable.get(tableKey) ?? []
      return {
        name: status.name,
        sql: sqlByName.get(status.name) ?? '',
        checks: detail?.definitions ?? [],
        checkStatus: status.checkStatus,
        heldLive: status.heldLive,
        error: status.error,
        rows: columns.length > 0 ? await rowCountOf(engine, status.name) : null,
        columns,
        timeColumn: detail?.timeColumn ?? null,
        dimensions: detail?.dimensions ?? {},
      }
    }),
  )
}

export async function metricsOf(
  engine: Engine,
): Promise<{ metrics: MetricOutcome[]; unreadableMetrics: UnreadableMetric[] }> {
  const { metrics, unreadable } = await engine.metricList(owner)
  const outcomes = await Promise.all(
    metrics.map(async (def): Promise<MetricOutcome> => {
      try {
        const result = await engine.queryMetric(owner, { metric: def.id, period: 'all_time', grain: null })
        const raw = result.rows[0]?.value
        const allTimeValue = typeof raw === 'number' && Number.isFinite(raw) ? raw : null
        return { def, allTimeValue, allTimeError: null }
      } catch (caught) {
        return { def, allTimeValue: null, allTimeError: errorMessage(caught) }
      }
    }),
  )
  return { metrics: outcomes, unreadableMetrics: unreadable }
}

export function projectContextOf(engine: Engine): Promise<ProjectContext> {
  return engine.projectContext(owner)
}

function buildDashboardOutcome(
  dashboard: DashboardDef,
  widgets: readonly WidgetResult[],
  blockedModels: readonly { name: string }[],
): DashboardOutcome {
  const widgetErrors: Record<string, string> = {}
  const widgetRows: Record<string, Record<string, unknown>[]> = {}
  for (const widget of widgets) {
    widgetRows[widget.id] = widget.result?.rows ?? []
    if (widget.error) widgetErrors[widget.id] = widget.error
  }
  const subject = {
    widgets: queryBlocks(dashboard),
    results: [...widgets],
    filters: dashboard.filters ?? [],
  }
  const brokenLiveValues: string[] = []
  for (const block of dashboard.blocks.filter(isText)) {
    for (const found of liveValuesIn(block.markdown)) {
      const state = liveValueState(found.reference, subject)
      if (state.state === 'broken') brokenLiveValues.push(`${found.source}: ${state.missing}`)
    }
  }
  return {
    id: dashboard.id,
    title: dashboard.title,
    filters: dashboard.filters ?? [],
    blocks: dashboard.blocks,
    widgetRows,
    widgetErrors,
    brokenLiveValues,
    blockedModels: blockedModels.map((model) => model.name),
  }
}

export async function dashboardsOf(engine: Engine): Promise<DashboardOutcome[]> {
  const definitions = await engine.dashboardList(owner)
  return Promise.all(
    definitions.map(async (def) => {
      const read = await engine.dashboard(owner, def.id)
      return buildDashboardOutcome(read.dashboard, read.widgets, read.blockedModels)
    }),
  )
}

export async function draftOf(
  engine: Engine,
  dashboardId: string,
  filterValues?: FilterValues,
): Promise<DashboardOutcome | null> {
  try {
    const read = await engine.dashboardDraft(owner, dashboardId, filterValues)
    return buildDashboardOutcome(read.dashboard, read.widgets, read.blockedModels)
  } catch {
    return null
  }
}
