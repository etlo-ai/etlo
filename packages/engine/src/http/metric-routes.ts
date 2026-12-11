import { z } from 'zod'
import { exploreInputSchema } from '../dashboards/explore-result.ts'
import { exploreRowsRequestSchema } from '../dashboards/rows-behind/index.ts'
import { browseInputSchema } from '../query/browse.ts'
import { readerSchema } from '../shared/readers.ts'
import { MAX_METRIC_BATCH_QUERIES } from '../engine-metrics.ts'
import { metricBodySchema, metricQueryOptionsSchema } from '../workspace/metric-file.ts'
import { route } from './route-table.ts'

const metricExploreInputSchema = exploreInputSchema.omit({ widgetId: true })
const metricExploreRowsInputSchema = exploreRowsRequestSchema
  .omit({ widgetId: true })
  .extend({ browse: browseInputSchema.optional() })
const metricBatchItemSchema = metricQueryOptionsSchema.extend({
  metric: z.string().min(1),
})
const metricQueryBatchInputSchema = z.object({
  queries: z.array(metricBatchItemSchema).max(MAX_METRIC_BATCH_QUERIES),
})

export const metricRoutes = {
  ...route('GET /api/metrics', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.metricCatalog(principal),
  }),
  ...route('GET /api/metrics/:id', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.metric(principal, id),
  }),
  ...route('PUT /api/metrics/:id', {
    permission: 'edit',
    input: metricBodySchema,
    handle: async (engine, [id], input, _request, principal) => {
      const { result, commit, head } = await engine.saveMetric(principal, { ...input, id })
      return { metric: result.metric, commit, head }
    },
  }),
  ...route('DELETE /api/metrics/:id', {
    permission: 'edit',
    input: z.object({ readers: z.array(readerSchema).optional() }),
    handle: async (engine, [id], input, _request, principal) => {
      const removed = await engine.deleteMetric(principal, id, { readers: input.readers })
      return { ok: true as const, commit: removed.commit }
    },
  }),
  ...route('GET /api/metrics/:id/readers', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.metricReaders(principal, id),
  }),
  ...route('POST /api/metrics/query-batch', {
    permission: 'read',
    input: metricQueryBatchInputSchema,
    handle: (engine, _params, input, request, principal) =>
      engine.queryMetricBatch(principal, input.queries, { signal: request.signal }),
  }),
  ...route('POST /api/metrics/:id/query', {
    permission: 'read',
    input: metricQueryOptionsSchema,
    handle: (engine, [id], input, request, principal) =>
      engine.queryMetric(principal, { ...input, metric: id }, { signal: request.signal }),
  }),
  ...route('POST /api/metrics/:id/explore', {
    permission: 'read',
    input: metricExploreInputSchema,
    handle: (engine, [id], input, _request, principal) => engine.exploreMetric(principal, id, input),
  }),
  ...route('POST /api/metrics/:id/explore/rows', {
    permission: 'read',
    input: metricExploreRowsInputSchema,
    handle: (engine, [id], input, _request, principal) => engine.exploreMetricRows(principal, id, input),
  }),
}
