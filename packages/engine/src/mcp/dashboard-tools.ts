import { z } from 'zod'
import { truncateCells } from '../shared/truncate-cells.ts'
import type { FilterValue } from '../shared/types.ts'
import { MAX_CELL_CHARS, MAX_QUERY_ROWS } from './query-tool.ts'
import type { McpServerTool } from './tools.ts'
import { trustOf } from './trust-envelope.ts'

const getDashboardInput = z.object({
  id: z.string().describe('A dashboard id, as get_workspace_context lists them'),
})

export const getDashboardTool: McpServerTool<typeof getDashboardInput> = {
  name: 'get_dashboard',
  description:
    'Read one dashboard: filters with defaults, blocks (widgets with SQL and text blocks), resolved live values at defaults, and any failing widgets. Use query_widget for widget rows.',
  inputSchema: getDashboardInput,
  async execute({ id }, { engine, caller: { principal } }) {
    const read = await engine.dashboardLiveValues(principal, id)
    const { dashboard } = read
    const failing = read.widgets.flatMap((widget) =>
      widget.error ? [{ id: widget.id, error: widget.error }] : [],
    )
    return {
      id: dashboard.id,
      title: dashboard.title,
      ...(dashboard.description ? { description: dashboard.description } : {}),
      timezone: read.timezone,
      filters: dashboard.filters ?? [],
      blocks: dashboard.blocks,
      liveValues: read.liveValues,
      ...(read.unresolved.length > 0 ? { unresolvedLiveValues: read.unresolved } : {}),
      ...(failing.length > 0 ? { failingWidgets: failing } : {}),
    }
  },
}

const selectItems = z.array(z.string().nullable())
const filterValues = z.record(
  z.string(),
  z.union([z.string(), z.number(), selectItems, z.record(z.string(), z.unknown()), z.null()]),
)

const queryWidgetInput = z.object({
  dashboardId: z.string().describe('The dashboard id'),
  widgetId: z.string().describe("The widget's block id, as get_dashboard lists it"),
  filters: filterValues
    .optional()
    .describe(
      'Filter overrides by id: preset/range, select list/{ exclude }, text/number { op, ... }, or null to clear',
    ),
})

export const queryWidgetTool: McpServerTool<typeof queryWidgetInput> = {
  name: 'query_widget',
  description: `Run one dashboard widget (same cache and filter compiler) at default or overridden filters. Returns up to ${MAX_QUERY_ROWS} rows (cells capped at ${MAX_CELL_CHARS} chars), comparison, grain, applied filters, cache/timing, tables, compiled SQL for run_query, and trust envelope (timezone, asOf, upstream warnings).`,
  inputSchema: queryWidgetInput,
  async execute({ dashboardId, widgetId, filters }, { engine, caller: { principal }, now, querySlot }) {
    return querySlot(async () => {
      const { dashboard, widget, read, sql, timezone } = await engine.widgetRead(
        principal,
        dashboardId,
        widgetId,
        (filters ?? {}) as Record<string, FilterValue | undefined>,
      )
      if (read.result === null) {
        throw new Error(`The widget ${widget.title} couldn't run: ${read.error ?? 'it has no result'}`)
      }
      const { columns, rows } = read.result
      const upstream = await engine.widgetUpstream(principal, dashboard.id, widget.id, read.dependencies)
      return {
        dashboard: { id: dashboard.id, title: dashboard.title },
        widget: { id: widget.id, title: widget.title, type: widget.type },
        timezone,
        columns: columns.map((column) => `${column.name} ${column.type}`),
        rows: truncateCells(rows.slice(0, MAX_QUERY_ROWS), MAX_CELL_CHARS),
        rowCount: rows.length,
        truncated: rows.length > MAX_QUERY_ROWS,
        comparison: read.comparison,
        grain: read.grain,
        appliedFilters: read.filters,
        ignoresFilters: read.ignoresFilters,
        cached: read.cached,
        computedAt: read.computedAt,
        durationMs: read.durationMs,
        tables: read.dependencies,
        sql,
        trust: await trustOf(engine, principal, upstream, now),
      }
    })
  },
}
