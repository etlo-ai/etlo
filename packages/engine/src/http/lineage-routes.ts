import { lineageInputSchema } from '../lineage/lineage-graph.ts'
import { route } from './route-table.ts'

export const lineageRoutes = {
  ...route('GET /api/lineage', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.projectLineage(principal),
  }),
  ...route('GET /api/tables/:id/lineage', {
    permission: 'read',
    input: lineageInputSchema,
    handle: (engine, [table], input, _, principal) => engine.lineage(principal, table, input.column),
  }),
}
