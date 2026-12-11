import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import { isDerivedMetric, type MetricDef } from '../shared/metrics.ts'
import type { ModelChecksDetail } from '../shared/model-checks.ts'
import { truncateCells } from '../shared/truncate-cells.ts'
import type { BlockDef, DashboardDef, ModelDef } from '../shared/types.ts'
import { dashboardShape } from '../workspace/dashboard-shape.ts'
import {
  modelChecksListSchema,
  modelDescriptionSchema,
  modelDimensionsSchema,
  modelNotesSchema,
  partitionBySchema,
} from '../workspace/model-checks-file.ts'
import { patchDashboardInputSchema, patchDashboardWithFeedback } from './dashboard-patch.ts'
import { MAX_MODELS_PER_READ, readModels } from './model-reads.ts'
import { saveModelsTool } from './model-writes.ts'
import { namesOrNone } from './names.ts'
import {
  saveDashboardWithFeedback,
  saveModelWithFeedback,
  saveProjectContextWithFeedback,
  withValueChanges,
} from './project-tool-feedback.ts'
import { offStreamsField } from './source-tools.ts'

type ListedConnector = Awaited<ReturnType<Engine['connectorList']>>[number]

function connectorForAgent(connector: ListedConnector) {
  const { id, name, description, streams } = connector
  return {
    id,
    name,
    description,
    ...(streams ? { streams: streams.map((s) => s.name) } : {}),
  }
}

const OVERVIEW_LINE_CHARS = 160

export function firstLineOf(text: string) {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '') ?? ''
  return line.trim().slice(0, OVERVIEW_LINE_CHARS)
}

function modelChecksOverview(detail: ModelChecksDetail | undefined) {
  if (!detail) return { checkStatus: 'none' as const }
  const checks = detail.definitions.map(({ id, kind, onFail }) => ({ id, kind, onFail }))
  const dimensions = detail.dimensions ? Object.keys(detail.dimensions).sort() : []
  return {
    ...(detail.partitionBy ? { partitionBy: detail.partitionBy } : {}),
    ...(detail.timeColumn ? { timeColumn: detail.timeColumn } : {}),
    ...(dimensions.length > 0 ? { dimensions } : {}),
    checkStatus: detail.status,
    ...(checks.length > 0 ? { checks } : {}),
    ...(detail.heldLive ? { heldLive: true } : {}),
    ...(detail.sidecarError ? { sidecarError: detail.sidecarError } : {}),
  }
}

function modelOverview(
  { name, sql }: ModelDef,
  detail: ModelChecksDetail | undefined,
  buildMs: number | undefined,
) {
  const line = firstLineOf(sql)
  const sidecarDescription = detail?.description
  const summary = sidecarDescription
    ? { name, description: sidecarDescription }
    : line.startsWith('--')
      ? { name, description: line.slice(2).trim() }
      : { name, firstLine: line }
  return { ...summary, ...modelChecksOverview(detail), ...(buildMs !== undefined ? { buildMs } : {}) }
}

function metricOverview(metric: MetricDef) {
  return {
    id: metric.id,
    label: metric.label,
    ...(isDerivedMetric(metric)
      ? { metrics: metric.metrics }
      : { model: metric.model, ...(metric.timeMode ? { timeMode: metric.timeMode } : {}) }),
    ...(metric.category ? { category: metric.category } : {}),
    ...(metric.description ? { description: metric.description } : {}),
    ...(metric.defaultGrain ? { defaultGrain: metric.defaultGrain } : {}),
    ...(metric.defaultPeriod ? { defaultPeriod: metric.defaultPeriod } : {}),
    ...(metric.target !== undefined ? { target: metric.target } : {}),
    ...(metric.format ? { format: metric.format } : {}),
  }
}

function blockOverview(block: BlockDef) {
  if (block.type === 'text') {
    const title = firstLineOf(block.markdown).replace(/^#+\s*/, '')
    return { id: block.id, type: block.type, title }
  }
  return { id: block.id, type: block.type, title: block.title }
}

const COMPACT_DASHBOARD_THRESHOLD = 5
const MAX_BATCH_QUERIES = 6

function dashboardOverview({ id, title, filters, blocks }: DashboardDef, compact: boolean) {
  const named = filters?.map((filter) => ({ id: filter.id, label: filter.label, type: filter.type }))
  return {
    id,
    title,
    ...(named ? { filters: named } : {}),
    ...(compact ? { blockCount: blocks.length } : { blocks: blocks.map(blockOverview) }),
  }
}

async function runSingleQuery(engine: Engine, principal: Principal, sql: string, maxRows?: number) {
  const started = performance.now()
  const result = await engine.query(principal, sql, maxRows ?? 50)
  const durationMs = Math.round(performance.now() - started)
  const [lintWarnings, profile] = await Promise.all([
    engine.lintAdHocSql(principal, sql).catch(() => []),
    durationMs >= SLOW_QUERY_PROFILE_MS
      ? engine.profileSql(principal, sql, 3_000).catch(() => null)
      : Promise.resolve(null),
  ])
  return {
    columns: result.columns.map((c) => `${c.name} ${c.type}`),
    rows: truncateCells(result.rows, 200, { nested: false }),
    truncated: result.truncated,
    durationMs,
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
    ...(profile ? { profile } : {}),
  }
}

function filterCatalog(
  tables: Awaited<ReturnType<Engine['catalog']>>,
  schema: string | undefined,
  search: string | undefined,
) {
  const schemaPrefix = schema?.trim().toLowerCase()
  const needle = search?.trim().toLowerCase()
  return tables.filter((entry) => {
    const name = entry.table.toLowerCase()
    if (schemaPrefix && !name.startsWith(`${schemaPrefix}.`)) return false
    if (needle && !name.includes(needle)) return false
    return true
  })
}

async function dashboardDefinition(engine: Engine, principal: Principal, id: string) {
  const dashboard = await engine.dashboardDefinition(principal, id)
  if (!dashboard) {
    const dashboards = await engine.dashboardList(principal)
    const known = namesOrNone(dashboards.map((candidate) => candidate.id))
    throw new Error(`Unknown dashboard "${id}". Dashboards: ${known}`)
  }
  const [timings, lintWarnings] = await Promise.all([
    engine.dashboardWidgetTimings(principal, id),
    engine.lintDashboard(principal, dashboard).catch(() => []),
  ])
  return {
    ...dashboard,
    ...(timings.size > 0 ? { cachedQueryMs: Object.fromEntries(timings) } : {}),
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
  }
}

const SLOW_QUERY_PROFILE_MS = 500

export function projectTools(engine: Engine, principal: Principal) {
  const inTurn = { changes: engine.turnChanges }
  return {
    list_tables: tool({
      description:
        'List queryable tables with row counts, column types, and compact column profiles (optional schema/search filter).',
      inputSchema: z.object({
        schema: z.string().optional(),
        search: z.string().optional(),
      }),
      execute: async ({ schema, search }) =>
        filterCatalog(await engine.catalog(principal, { profiles: true }), schema, search),
    }),

    run_query: tool({
      description:
        'Run one (sql) or up to 6 (queries) read-only DuckDB SELECTs in parallel (<= 100 rows each). Batch independent exploratory queries.',
      inputSchema: z.object({
        sql: z.string().optional(),
        maxRows: z.number().int().min(1).max(100).optional(),
        queries: z
          .array(
            z.object({
              label: z.string().optional(),
              sql: z.string(),
              maxRows: z.number().int().min(1).max(100).optional(),
            }),
          )
          .min(1)
          .max(MAX_BATCH_QUERIES)
          .optional(),
      }),
      execute: async ({ sql, maxRows, queries }) => {
        if (queries !== undefined) {
          if (sql !== undefined) throw new Error('Send either sql or queries, not both.')
          const results = await Promise.all(
            queries.map(async (item) => ({
              ...(item.label ? { label: item.label } : {}),
              ...(await runSingleQuery(engine, principal, item.sql, item.maxRows ?? maxRows)),
            })),
          )
          return { results }
        }
        if (sql === undefined) throw new Error('Send sql or queries.')
        return runSingleQuery(engine, principal, sql, maxRows)
      },
    }),

    verify_query_rewrite: tool({
      description:
        'Verify two read-only DuckDB SELECT queries return identical rows (schema + multiset) and benchmark speedup and row-group savings.',
      inputSchema: z.object({
        originalSql: z.string(),
        candidateSql: z.string(),
        exact: z.boolean().optional(),
      }),
      execute: ({ originalSql, candidateSql, exact }) =>
        engine.verifyQueryRewrite(principal, originalSql, candidateSql, { exact }),
    }),

    get_project: tool({
      description:
        'Overview of connectors, sources, models (metadata/checks/buildMs), metrics, dashboards (titles/filters/blocks), and folders without SQL.',
      inputSchema: z.object({}),
      execute: async () => {
        const [
          sources,
          models,
          modelChecks,
          modelTimings,
          metricFiles,
          dashboards,
          dashboardFolders,
          connectors,
        ] = await Promise.all([
          engine.sourceList(principal),
          engine.modelList(principal),
          engine.allModelChecks(principal),
          engine.modelBuildTimings(principal),
          engine.metricList(principal),
          engine.dashboardList(principal),
          engine.dashboardFolderList(principal),
          engine.connectorList(principal),
        ])
        const checksByModel = new Map(modelChecks.map((detail) => [detail.model, detail]))
        return {
          connectors: connectors.map((connector) => ({
            ...connectorForAgent(connector),
            origin: connector.origin,
            ...(connector.errors.length > 0 ? { errors: connector.errors } : {}),
          })),
          sources: sources.map((source) => {
            const { id, name, connector, schedule } = source
            return { id, name, connector, schedule, ...offStreamsField(source) }
          }),
          models: models.map((model) =>
            modelOverview(model, checksByModel.get(model.name), modelTimings.get(model.name)),
          ),
          metrics: metricFiles.metrics.map(metricOverview),
          ...(metricFiles.unreadable.length > 0 ? { unreadableMetrics: metricFiles.unreadable } : {}),
          dashboards: dashboards.map((dashboard) =>
            dashboardOverview(dashboard, dashboards.length > COMPACT_DASHBOARD_THRESHOLD),
          ),
          dashboardFolders,
        }
      },
    }),

    get_dashboard: tool({
      description:
        'Read one existing dashboard (check get_project first if unsure it exists) with SQL, options, cachedQueryMs, and lintWarnings.',
      inputSchema: z.object({ id: z.string() }),
      execute: ({ id }) => dashboardDefinition(engine, principal, id),
    }),

    get_model: tool({
      description:
        'Read one (name) or several (names) models with SQL, sidecar metadata, checks, buildMs, and lintWarnings.',
      inputSchema: z.object({
        name: z.string().optional().describe('One model name'),
        names: z
          .array(z.string())
          .min(1)
          .max(MAX_MODELS_PER_READ)
          .optional()
          .describe('Several model names to read in one call; an unknown name errors only for that entry'),
      }),
      execute: (input) => readModels(engine, principal, input),
    }),

    get_lineage: tool({
      description:
        'Trace upstream source columns and downstream models, metrics, dashboard widgets, and live values for a table or one of its columns. Use it before renaming or removing a column to see what reads it.',
      inputSchema: z.object({
        table: z.string().describe('qualified table name, such as demo.deal or models.deals'),
        column: z.string().optional().describe('optional column name within the table'),
      }),
      execute: ({ table, column }) => engine.lineage(principal, table, column),
    }),

    save_model: tool({
      description:
        'Create/replace models/<name>.sql and optional sidecar metadata/checks/partitionBy (omit field to keep, null to clear; metadata-only skips rebuild). Rolls back on SQL or blocking-check error.',
      inputSchema: z.object({
        name: z.string().describe('lowercase snake_case'),
        sql: z.string(),
        checks: modelChecksListSchema
          .nullable()
          .optional()
          .describe(
            'Optional model checks written to models/<name>.json; omit to keep existing checks, pass [] or null to remove them',
          ),
        partitionBy: partitionBySchema
          .nullable()
          .optional()
          .describe(
            'Optional DATE or TIMESTAMP output column name written to models/<name>.json for incremental partition rebuilds; omit to keep existing partitionBy unchanged, pass null to remove it',
          ),
        description: modelDescriptionSchema
          .nullable()
          .optional()
          .describe('Optional plain-English model description; omit to keep existing, pass null to clear'),
        timeColumn: partitionBySchema
          .nullable()
          .optional()
          .describe(
            'Optional default DATE or TIMESTAMP column for metrics; omit to keep existing, pass null to clear',
          ),
        dimensions: modelDimensionsSchema
          .nullable()
          .optional()
          .describe(
            'Optional map of canonical dimension key to { label?, description?, column? } for metrics; omit to keep existing, pass null to clear',
          ),
        notes: modelNotesSchema
          .nullable()
          .optional()
          .describe(
            'Optional authoring caveats or domain notes for the model; omit to keep existing, pass null to clear',
          ),
      }),
      execute: (input) => saveModelWithFeedback(engine, principal, inTurn, input),
    }),

    save_models: saveModelsTool(engine, principal, withValueChanges),

    delete_model: tool({
      description:
        'Delete models/<name>.sql and its table. Refused while another model or a dashboard reads it: change or delete those first.',
      inputSchema: z.object({ name: z.string() }),
      execute: async ({ name }) => {
        await engine.deleteModel(principal, name, inTurn)
        return withValueChanges(engine, principal, { deleted: `models.${name}` })
      },
    }),

    save_dashboard: tool({
      description:
        'Create a new dashboard or replace one whole. For targeted edits to an existing dashboard, prefer patch_dashboard instead. Every widget query is run first; if any fails, nothing is saved and the errors are returned.',
      inputSchema: dashboardShape,
      execute: (dashboard) => saveDashboardWithFeedback(engine, principal, inTurn, dashboard),
    }),

    patch_dashboard: tool({
      description:
        'Patch an existing dashboard atomically (same block/filter shapes as save_dashboard; updateBlocks sends only changed fields, null clears, "inherit" clears grain). Read with get_dashboard first; nothing saves on error.',
      inputSchema: patchDashboardInputSchema,
      execute: (input) => patchDashboardWithFeedback(engine, principal, inTurn, input),
    }),

    delete_dashboard: tool({
      description: 'Delete a dashboard. Undoing the turn brings it back.',
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        await engine.deleteDashboard(principal, id, inTurn)
        return withValueChanges(engine, principal, { deleted: id })
      },
    }),

    save_project_context: tool({
      description:
        'Save or clear context.md (durable non-metric business rules, <= 8 KB Markdown; empty string clears).',
      inputSchema: z.object({
        markdown: z
          .string()
          .describe(
            'Complete plain Markdown content for context.md (at most 8,192 UTF-8 bytes). Pass an empty string to clear it.',
          ),
      }),
      execute: ({ markdown }) => saveProjectContextWithFeedback(engine, principal, inTurn, markdown),
    }),
  }
}
