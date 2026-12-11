import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { QueryProfileSummary } from '../dashboards/query-profile.ts'
import type { SaveCost } from '../dashboards/save-cost.ts'
import type { Engine } from '../engine.ts'
import type { ModelChecksDetail } from '../shared/model-checks.ts'
import { truncateCells } from '../shared/truncate-cells.ts'
import type { BlockDef, DashboardDef, ModelDef } from '../shared/types.ts'
import { normalizeBlocks } from '../workspace/dashboard-file.ts'
import { dashboardShape } from '../workspace/dashboard-shape.ts'
import { isDerivedMetric, type MetricDef } from '../shared/metrics.ts'
import {
  modelChecksListSchema,
  modelDescriptionSchema,
  modelDimensionsSchema,
  modelNotesSchema,
  partitionBySchema,
} from '../workspace/model-checks-file.ts'
import { PROJECT_CONTEXT_FILE } from '../workspace/project-context.ts'
import { MAX_MODELS_PER_READ, readModels } from './model-reads.ts'
import { saveModelsTool } from './model-writes.ts'
import { namesOrNone } from './names.ts'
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

function dashboardOverview({ id, title, filters, blocks }: DashboardDef) {
  const named = filters?.map((filter) => ({ id: filter.id, label: filter.label, type: filter.type }))
  return { id, title, ...(named ? { filters: named } : {}), blocks: blocks.map(blockOverview) }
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

const VALUE_CHANGE_CELL_CHARS = 200
const SLOW_QUERY_PROFILE_MS = 500
const SLOW_MODEL_PROFILE_MS = 5_000

async function profileSlowModel(
  engine: Engine,
  principal: Principal,
  name: string,
  sql: string,
  cost: SaveCost,
): Promise<QueryProfileSummary | null> {
  const own = cost.models.find((entry) => entry.name === name)
  if (!own || own.buildMs < SLOW_MODEL_PROFILE_MS) return null
  return engine.profileSql(principal, sql, 5_000).catch(() => null)
}

export async function withValueChanges<T extends object>(engine: Engine, principal: Principal, result: T) {
  const valueChanges = structuredClone(await engine.turnValueChanges(principal))
  for (const widget of valueChanges.changed) {
    for (const change of widget.changes) {
      if (change.kind !== 'rows') continue
      const rows = change.differing.map((differing) => differing.row)
      truncateCells(rows, VALUE_CHANGE_CELL_CHARS, { nested: false })
    }
  }
  return { ...result, valueChanges }
}

export function projectTools(engine: Engine, principal: Principal) {
  const inTurn = { changes: engine.turnChanges }
  return {
    list_tables: tool({
      description:
        'List every table you can query (source tables and models) with row counts, column types, and compact column profiles (date ranges, low-cardinality distinct values, null rates).',
      inputSchema: z.object({}),
      execute: () => engine.catalog(principal, { profiles: true }),
    }),

    run_query: tool({
      description:
        'Run one read-only DuckDB SELECT and return up to 100 rows. Use it to explore data, check join keys and verify numbers.',
      inputSchema: z.object({
        sql: z.string(),
        maxRows: z.number().int().min(1).max(100).optional(),
      }),
      execute: async ({ sql, maxRows }) => {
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
        "An overview of the project: the connectors (built-in and the project's own, including those added from " +
        'the community) and sources, the models (each with its description or first line, timeColumn, dimensions, partitionBy, buildMs, checks and check status), the governed metrics, the dashboards (title, filters and ' +
        "each block's id, type and title), and dashboardFolders (sidebar folder ids, names, colors, and dashboard ids). It holds no SQL: get_dashboard reads a whole dashboard, get_model one " +
        "or several models' SQL and sidecar metadata, list_metrics reads full metric definitions, get_connector a connector's outline and get_stream one of its streams.",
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
          dashboards: dashboards.map(dashboardOverview),
          dashboardFolders,
        }
      },
    }),

    get_dashboard: tool({
      description:
        "Read one dashboard's whole definition, as save_dashboard takes it: its filters and every block with its " +
        'SQL and options, plus cachedQueryMs (default-filter widget timings) and any lintWarnings when present. Read the dashboard you change before saving it.',
      inputSchema: z.object({ id: z.string() }),
      execute: ({ id }) => dashboardDefinition(engine, principal, id),
    }),

    get_model: tool({
      description:
        "Read one model's SQL, partitionBy, buildMs, checks, current check status, and any lintWarnings (name) or several models in one call (names), as save_model takes them (models/<name>.sql and models/<name>.json). Pass names whenever you need more than one model.",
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
        'Create or replace models/<name>.sql (and optionally models/<name>.json checks, partitionBy, description, timeColumn, dimensions, and notes) and build it as models.<name>. ' +
        'The SQL must be one SELECT. Omit any sidecar field to keep it unchanged; pass null (or [] for checks) to remove it. ' +
        'Editing only metadata (description, timeColumn, dimensions, notes) skips rebuilding the DuckDB table. ' +
        'On SQL error, invalid column reference, or blocking check failure, both files are rolled back and the error is returned.',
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
      execute: async ({ name, sql, checks, partitionBy, description, timeColumn, dimensions, notes }) => {
        const options = {
          ...inTurn,
          ...(checks === undefined ? {} : { checks }),
          ...(partitionBy === undefined ? {} : { partitionBy }),
          ...(description === undefined ? {} : { description }),
          ...(timeColumn === undefined ? {} : { timeColumn }),
          ...(dimensions === undefined ? {} : { dimensions }),
          ...(notes === undefined ? {} : { notes }),
        }
        const saved = await engine.saveModel(principal, name, sql, options)
        const rowCount = await engine.turnRowCount(principal, saved.result.table)
        const cost = engine.turnSaveCost(principal, saved.work)
        const [reported, lintWarnings, profile] = await Promise.all([
          withValueChanges(engine, principal, { ...saved.result, rowCount }),
          engine.lintModelSql(principal, {
            name,
            sql,
            builtRows: saved.result.rows,
            partitionBy: saved.result.partitionBy,
          }),
          profileSlowModel(engine, principal, name, sql, cost),
        ])
        return {
          ...reported,
          cost,
          ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
          ...(profile ? { profile } : {}),
        }
      },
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
        'Create or replace a whole dashboard. To change one, read it with get_dashboard and send it complete with ' +
        'your change. Every widget query is run first; if any fails, nothing is saved and the errors are returned.',
      inputSchema: dashboardShape,
      execute: async (dashboard) => {
        const normalized = normalizeBlocks(dashboard)
        const saved = await engine.saveDashboard(principal, normalized, {
          ...inTurn,
          unresolvedWritten: 'refuse',
        })
        if (!('work' in saved)) return saved.result
        const cost = engine.turnSaveCost(principal, saved.work)
        const [reported, lintWarnings, profiles] = await Promise.all([
          withValueChanges(engine, principal, saved.result),
          engine.lintDashboard(principal, normalized),
          engine.profileSlowDashboardWidgets(principal, normalized, cost),
        ])
        return {
          ...reported,
          cost,
          ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
          ...(profiles.length > 0 ? { profiles } : {}),
        }
      },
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
        'Create, update or clear the project context file (context.md) holding durable non-metric business rules (fiscal calendar, test-account exclusions, acronyms, caveats). Send the complete updated Markdown (at most 8 KB), preserving existing rules that still apply. Saved as part of this agent turn and undone with it.',
      inputSchema: z.object({
        markdown: z
          .string()
          .describe(
            'Complete plain Markdown content for context.md (at most 8,192 UTF-8 bytes). Pass an empty string to clear it.',
          ),
      }),
      execute: async ({ markdown }) => {
        const saved = await engine.saveProjectContext(principal, markdown, inTurn)
        return {
          path: PROJECT_CONTEXT_FILE,
          status: saved.result.kind === 'present' ? ('saved' as const) : ('cleared' as const),
          bytes: saved.result.bytes,
        }
      },
    }),
  }
}
