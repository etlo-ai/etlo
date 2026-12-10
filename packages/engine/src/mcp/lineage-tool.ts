import { z } from 'zod'
import type { Engine } from '../engine.ts'
import { inSyncSchema, landedTableOf } from '../shared/warehouse-names.ts'
import type { SourceOverview } from '../sync/sync-overview.ts'
import type { McpServerTool } from './tools.ts'

type LineageResult = Awaited<ReturnType<Engine['lineage']>>

interface TableStreamHealth {
  source: string
  stream: string | null
  health: string | null
  lastSucceededAt: string | null
}

export function streamsByTable(sources: SourceOverview[]) {
  const byTable = new Map<string, TableStreamHealth>()
  for (const source of sources) {
    const health = new Map(source.streamHealth.map((entry) => [entry.stream, entry.health]))
    for (const table of source.tables) {
      byTable.set(table.name, {
        source: source.id,
        stream: table.stream,
        health: table.stream === null ? null : (health.get(table.stream) ?? null),
        lastSucceededAt: table.updatedAt,
      })
    }
  }
  return byTable
}

const ref = ({ table, column }: { table: string; column: string }) => `${table}.${column}`

export function compactLineage(lineage: LineageResult, streams: Map<string, TableStreamHealth>) {
  const { target, upstream, downstream } = lineage
  const streamOf = (table: string) => {
    const stream = streams.get(landedTableOf(table))
    return stream ? { stream } : {}
  }
  const columns = lineage.columns.filter((entry) => entry.upstream.length > 0)
  return {
    target: { ...target, ...(target.tableKind === 'source' ? streamOf(target.table) : {}) },
    upstream: {
      tables: upstream.tables.map((table) => ({
        table: table.table,
        kind: table.tableKind,
        direct: table.direct,
        ...(table.tableKind === 'source' ? streamOf(table.table) : {}),
      })),
      columns: upstream.projection.map(ref),
      filters: upstream.filters.map((filter) => ({ column: ref(filter), clauses: filter.clauses })),
    },
    downstream: {
      models: downstream.models.map(({ model, column, via, clauses, direct }) => ({
        model,
        column,
        via,
        ...(clauses.length > 0 ? { clauses } : {}),
        direct,
      })),
      metrics: downstream.metrics.map(({ id, label, model, via, clauses }) => ({
        id,
        label,
        model,
        via,
        ...(clauses.length > 0 ? { clauses } : {}),
      })),
      widgets: downstream.widgets.map(({ dashboardId, widgetId, widgetTitle, column, via, clauses }) => ({
        dashboard: dashboardId,
        widget: widgetId,
        title: widgetTitle,
        column,
        via,
        ...(clauses.length > 0 ? { clauses } : {}),
      })),
      liveValues: downstream.liveValues.map(({ dashboardId, blockId, liveValue }) => ({
        dashboard: dashboardId,
        block: blockId,
        liveValue,
      })),
    },
    ...(columns.length > 0
      ? { columns: columns.map((entry) => ({ column: entry.column, upstream: entry.upstream.map(ref) })) }
      : {}),
    ...(lineage.partial
      ? {
          partial: lineage.partialNodes.map(({ kind, id, dashboardId, reason }) => ({
            kind,
            id,
            dashboardId,
            reason,
          })),
        }
      : {}),
  }
}

const getLineageInput = z.object({
  table: z.string().describe('A qualified table, such as demo.deal or models.deals'),
  column: z.string().optional().describe('One column of that table; omit for the whole table'),
})

export const getLineageTool: McpServerTool<typeof getLineageInput> = {
  name: 'get_lineage',
  description:
    'Trace a table, or one of its columns, end to end: upstream to the synced source tables and columns it is built from (each source table with its stream, stream health and last successful sync), and downstream to the models, dashboard widgets and live values that read it. Columns are written table.column; via says whether a reader projects it, filters on it or reads the whole table. Use it before trusting or explaining a number, or to see what a change to a column would break. partial lists SQL whose lineage could not be fully traced.',
  inputSchema: getLineageInput,
  async execute({ table, column }, { engine, caller: { principal } }) {
    if (inSyncSchema(table.trim().split('.').at(-2) ?? '')) {
      throw new Error(
        `get_lineage traces source tables and models; ${table} is in Etlo's internal sync bookkeeping, which has no lineage to read. Pick a table list_tables lists.`,
      )
    }
    const [lineage, sources] = await Promise.all([
      engine.lineage(principal, table, column),
      engine.sourceStatuses(principal),
    ])
    return compactLineage(lineage, streamsByTable(sources))
  },
}
