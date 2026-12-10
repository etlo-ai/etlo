import { z } from 'zod'
import { isDerivedMetric, type MetricDef } from '../shared/metrics.ts'
import type { ModelChecksDetail } from '../shared/model-checks.ts'
import type { BlockDef, DashboardDef, ModelDef } from '../shared/types.ts'
import type { SourceOverview } from '../sync/sync-overview.ts'
import { MODELS_SCHEMA } from '../shared/warehouse-names.ts'
import { streamsByTable } from './lineage-tool.ts'
import type { McpServerTool } from './tools.ts'

const OVERVIEW_LINE_CHARS = 160

function firstLineOf(text: string) {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '') ?? ''
  return line.trim().slice(0, OVERVIEW_LINE_CHARS)
}

function modelSidecarSummary(detail: ModelChecksDetail | undefined) {
  if (!detail) return {}
  const dimensions = detail.dimensions ? Object.keys(detail.dimensions).sort() : []
  return {
    ...(detail.timeColumn ? { timeColumn: detail.timeColumn } : {}),
    ...(dimensions.length > 0 ? { dimensions } : {}),
    ...(detail.partitionBy ? { partitionBy: detail.partitionBy } : {}),
  }
}

function modelOverview({ name, sql }: ModelDef, error: string | null, detail: ModelChecksDetail | undefined) {
  const line = firstLineOf(sql)
  const summary = detail?.description
    ? { description: detail.description }
    : line.startsWith('--')
      ? { description: line.slice(2).trim() }
      : { firstLine: line }
  return {
    name,
    ...summary,
    ...modelSidecarSummary(detail),
    ...(error ? { error } : {}),
  }
}

function metricDefaultsSummary(metric: MetricDef) {
  return {
    ...(!isDerivedMetric(metric) && metric.timeMode ? { timeMode: metric.timeMode } : {}),
    ...(metric.defaultGrain ? { defaultGrain: metric.defaultGrain } : {}),
    ...(metric.defaultPeriod ? { defaultPeriod: metric.defaultPeriod } : {}),
    ...(metric.target !== undefined ? { target: metric.target } : {}),
    ...(metric.format ? { format: metric.format } : {}),
    ...(!isDerivedMetric(metric) && metric.dimensions ? { dimensions: metric.dimensions } : {}),
  }
}

function metricOverview(metric: MetricDef) {
  return {
    id: metric.id,
    label: metric.label,
    ...(isDerivedMetric(metric) ? { metrics: metric.metrics } : { model: metric.model }),
    ...(metric.category ? { category: metric.category } : {}),
    ...(metric.description ? { description: metric.description } : {}),
    ...(metric.synonyms?.length ? { synonyms: metric.synonyms } : {}),
    ...metricDefaultsSummary(metric),
  }
}

function blockOverview(block: BlockDef) {
  if (block.type === 'text') {
    return { id: block.id, type: block.type, title: firstLineOf(block.markdown).replace(/^#+\s*/, '') }
  }
  return { id: block.id, type: block.type, title: block.title }
}

function dashboardOverview({ id, title, description, filters, blocks }: DashboardDef) {
  const named = filters?.map((filter) => ({ id: filter.id, label: filter.label, type: filter.type }))
  return {
    id,
    title,
    ...(description ? { description } : {}),
    ...(named ? { filters: named } : {}),
    blocks: blocks.map(blockOverview),
  }
}

export function streamsOff(source: SourceOverview) {
  const off = Object.entries(source.streams ?? {})
    .filter(([, settings]) => settings.enabled === false)
    .map(([name]) => name)
  return off.length > 0 ? { streamsOff: off } : {}
}

function sourceOverview(source: SourceOverview) {
  return {
    id: source.id,
    name: source.name,
    connector: source.connector,
    state: source.state,
    syncing: source.syncing,
    syncedAt: source.syncedAt,
    ...(source.schedulePaused ? { schedulePaused: true } : {}),
    ...streamsOff(source),
    tables: source.tables.length,
  }
}

export const getWorkspaceContextTool: McpServerTool = {
  name: 'get_workspace_context',
  description:
    'One compact overview of the workspace: the project timezone, projectContext (read-only Markdown business rules from context.md when present), each source with its source status, each model with its description, timeColumn, and dimensions (and last build error, if any), each governed metric (category, defaults, target), and each dashboard with its filters and blocks. Call it first.',
  inputSchema: z.object({}),
  async execute(_input, { engine, caller: { principal } }) {
    const [project, projectContext, sources, modelStatuses, models, checks, metricFiles, dashboards] =
      await Promise.all([
        engine.projectSettings(principal),
        engine.projectContext(principal),
        engine.sourceStatuses(principal),
        engine.modelStatuses(principal),
        engine.modelList(principal),
        engine.allModelChecks(principal),
        engine.metricList(principal),
        engine.dashboardList(principal),
      ])
    const errors = new Map(modelStatuses.map((model) => [model.name, model.error]))
    const details = new Map(checks.map((detail) => [detail.model, detail]))
    return {
      ...(project.name !== null ? { name: project.name } : {}),
      timezone: project.timezone,
      currency: project.currency,
      weekStart: project.weekStart,
      projectContext: projectContext.kind === 'present' ? projectContext.markdown : null,
      ...(projectContext.kind === 'problem' ? { projectContextError: projectContext.problem } : {}),
      sources: sources.map(sourceOverview),
      models: models.map((model) =>
        modelOverview(model, errors.get(model.name) ?? null, details.get(model.name)),
      ),
      metrics: metricFiles.metrics.map(metricOverview),
      ...(metricFiles.unreadable.length > 0 ? { unreadableMetrics: metricFiles.unreadable } : {}),
      dashboards: dashboards.map(dashboardOverview),
    }
  },
}

const listTablesInput = z.object({
  schema: z.string().optional().describe('Only the tables in this schema: a source id, or "models"'),
})

export const listTablesTool: McpServerTool<typeof listTablesInput> = {
  name: 'list_tables',
  description:
    'List the queryable tables: source tables and models, with row counts and column types. A source table also names its source and stream, the stream health, and when the stream last synced successfully (lastSucceededAt).',
  inputSchema: listTablesInput,
  async execute({ schema }, { engine, caller: { principal } }) {
    const [catalog, sources] = await Promise.all([
      engine.catalog(principal),
      engine.sourceStatuses(principal),
    ])
    const streams = streamsByTable(sources)
    const tables = catalog.filter((entry) => schema === undefined || entry.table.startsWith(`${schema}.`))
    return {
      tables: tables.map(({ table, rows, columns }) => {
        const schemaName = table.slice(0, table.indexOf('.'))
        if (schemaName === MODELS_SCHEMA) return { table, kind: 'model' as const, rows, columns }
        const stream = streams.get(table)
        return {
          table,
          kind: 'source' as const,
          rows,
          columns,
          sourceId: stream?.source ?? schemaName,
          stream: stream?.stream ?? null,
          streamHealth: stream?.health ?? null,
          lastSucceededAt: stream?.lastSucceededAt ?? null,
        }
      }),
    }
  },
}
