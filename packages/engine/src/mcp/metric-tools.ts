import { GRAINS } from '@etlo/calendar'
import { z } from 'zod'
import { leafModelsOfMetric } from '../shared/metrics.ts'
import { truncateCells } from '../shared/truncate-cells.ts'
import { MAX_CELL_CHARS, MAX_QUERY_ROWS } from './query-tool.ts'
import type { McpServerTool } from './tools.ts'

const GRAIN_INPUTS = [...GRAINS, 'auto'] as const
const scalarFilterSchema = z.union([z.string().max(500), z.number().finite(), z.boolean()])

const listMetricsInput = z.object({
  id: z.string().optional().describe('Read one metric by id'),
  category: z.string().optional().describe('Filter metrics by category'),
  model: z
    .string()
    .optional()
    .describe('Filter metrics by backing model name (includes derived metrics reading it)'),
})

export const listMetricsTool: McpServerTool<typeof listMetricsInput> = {
  name: 'list_metrics',
  description:
    'List governed single-model and derived metrics defined in the project (with SQL, rows predicate or input metrics map, dimensions, defaults, category, target, and formatting), plus any unreadable metrics. Filter optionally by id, category, or model.',
  inputSchema: listMetricsInput,
  async execute({ id, category, model }, { engine, caller: { principal } }) {
    if (id !== undefined) {
      return { metric: await engine.metric(principal, id) }
    }
    const { metrics, unreadable } = await engine.metricList(principal)
    const byId = new Map(metrics.map((metric) => [metric.id, metric]))
    const filtered = metrics.filter((metric) => {
      if (category !== undefined && metric.category?.toLowerCase() !== category.toLowerCase()) return false
      if (model !== undefined && !leafModelsOfMetric(metric, byId).has(model)) return false
      return true
    })
    return {
      metrics: filtered,
      ...(unreadable.length > 0 ? { unreadable } : {}),
    }
  },
}

const queryMetricInput = z
  .object({
    metric: z.string().describe('Metric id, as get_workspace_context or list_metrics lists them'),
    period: z.string().trim().min(1).nullable().optional(),
    grain: z.enum(GRAIN_INPUTS).nullable().optional(),
    breakdown: z.string().trim().min(1).optional(),
    filters: z
      .record(z.string(), z.union([scalarFilterSchema, z.array(scalarFilterSchema).min(1).max(100)]))
      .optional(),
    compare: z.enum(['previous', 'year_ago']).optional(),
    limit: z.number().int().min(1).max(MAX_QUERY_ROWS).optional(),
  })
  .strict()

export const queryMetricTool: McpServerTool<typeof queryMetricInput> = {
  name: 'query_metric',
  description: `Run one governed metric deterministically with optional period, grain, breakdown dimension, bound-parameter filters, and comparison period. Falls back to the metric defaultPeriod and defaultGrain when omitted. Returns up to ${MAX_QUERY_ROWS} rows (cells cut to ${MAX_CELL_CHARS} characters), comparison bounds, target (when set), compiled SQL, and the trust envelope.`,
  inputSchema: queryMetricInput,
  async execute(input, { engine, caller: { principal }, signal, now, querySlot }) {
    return querySlot(async () => {
      const limit = Math.min(input.limit ?? MAX_QUERY_ROWS, MAX_QUERY_ROWS)
      const result = await engine.queryMetric(principal, { ...input, limit }, { signal, now })
      return {
        ...result,
        columns: result.columns.map((column) => `${column.name} ${column.type}`),
        rows: truncateCells(result.rows.slice(0, MAX_QUERY_ROWS), MAX_CELL_CHARS),
        ...(result.comparisonRows
          ? {
              comparisonRows: truncateCells(result.comparisonRows.slice(0, MAX_QUERY_ROWS), MAX_CELL_CHARS),
            }
          : {}),
      }
    })
  },
}
