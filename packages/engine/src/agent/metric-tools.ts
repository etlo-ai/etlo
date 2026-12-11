import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import { leafModelsOfMetric } from '../shared/metrics.ts'
import { truncateCells } from '../shared/truncate-cells.ts'
import { metricFileSchema, metricQueryOptionsSchema } from '../workspace/metric-file.ts'
import { withValueChanges } from './project-tool-feedback.ts'

const MAX_AGENT_METRIC_ROWS = 100
const MAX_AGENT_CELL_CHARS = 200

const listMetricsInput = z.object({
  id: z.string().optional().describe('Read one metric by id'),
  category: z.string().optional().describe('Filter metrics by category'),
  model: z
    .string()
    .optional()
    .describe('Filter metrics by backing model name (includes derived metrics reading it)'),
})

const queryMetricInput = metricQueryOptionsSchema.extend({
  metric: z.string().describe('Metric id, as list_metrics or get_project lists them'),
})

export function metricTools(engine: Engine, principal: Principal) {
  const inTurn = { changes: engine.turnChanges }
  return {
    list_metrics: tool({
      description:
        'List governed single-model and derived metrics defined in metrics/<id>.json (optionally filtered by id, category, or backing model), along with any unreadable metrics.',
      inputSchema: listMetricsInput,
      execute: async ({ id, category, model }) => {
        if (id !== undefined) {
          return { metric: await engine.metric(principal, id) }
        }
        const { metrics, unreadable } = await engine.metricList(principal)
        const byId = new Map(metrics.map((metric) => [metric.id, metric]))
        const filtered = metrics.filter((metric) => {
          if (category !== undefined && metric.category?.toLowerCase() !== category.toLowerCase()) {
            return false
          }
          if (model !== undefined && !leafModelsOfMetric(metric, byId).has(model)) return false
          return true
        })
        return {
          metrics: filtered,
          ...(unreadable.length > 0 ? { unreadable } : {}),
        }
      },
    }),

    save_metric: tool({
      description:
        'Save a single-model metric (model + aggregate sql + optional rows/timeMode; inherit timeColumn/dimensions by omitting) or derived metric (metrics map of >=2 aliases + scalar sql, acyclic max depth 4). Validated via DuckDB AST and dry-run.',
      inputSchema: metricFileSchema,
      execute: async (metric) => {
        const saved = await engine.saveMetric(principal, metric, inTurn)
        const [reported, lintWarnings] = await Promise.all([
          withValueChanges(engine, principal, saved.result),
          engine.lintMetricDef(principal, saved.result.metric),
        ])
        return {
          ...reported,
          ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
        }
      },
    }),

    delete_metric: tool({
      description: 'Delete a governed metric from metrics/<id>.json. Refused while anything reads it.',
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        await engine.deleteMetric(principal, id, inTurn)
        return withValueChanges(engine, principal, { deleted: id })
      },
    }),

    query_metric: tool({
      description:
        'Query a governed metric with optional period, grain, breakdown, filters, and compare. Falls back to defaultPeriod/defaultGrain when omitted (null overrides). Returns rows, compiled SQL, target, and trust envelope.',
      inputSchema: queryMetricInput,
      execute: async (input) => {
        const result = await engine.queryMetric(principal, {
          ...input,
          limit: Math.min(input.limit ?? MAX_AGENT_METRIC_ROWS, MAX_AGENT_METRIC_ROWS),
        })
        return {
          ...result,
          rows: truncateCells(result.rows, MAX_AGENT_CELL_CHARS, { nested: false }),
          ...(result.comparisonRows
            ? {
                comparisonRows: truncateCells(result.comparisonRows, MAX_AGENT_CELL_CHARS, {
                  nested: false,
                }),
              }
            : {}),
        }
      },
    }),
  }
}
