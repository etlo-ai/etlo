import { z } from 'zod'
import { exploreInputSchema } from '../dashboards/explore-result.ts'
import { exploreRowsRequestSchema } from '../dashboards/rows-behind/index.ts'
import { browseInputSchema } from '../query/browse.ts'
import type { DashboardDef } from '../shared/types.ts'
import type { ChangeResult } from '../workspace/project-change.ts'
import { filtersParam } from './api-params.ts'
import { route } from './route-table.ts'

function ifMatch(request: Request) {
  return request.headers.get('if-match') ?? undefined
}

function savedDashboard({ result, commit, head }: ChangeResult<DashboardDef>) {
  return { dashboard: result, commit, head }
}

export const dashboardRoutes = {
  ...route('GET /api/dashboards/:id', {
    permission: 'read',
    input: z.object({ filters: filtersParam }),
    handle: (engine, [id], input, _request, principal) => engine.dashboard(principal, id, input.filters),
  }),
  ...route('GET /api/dashboards/:id/filter-options', {
    permission: 'read',
    input: z.object({ filters: filtersParam }),
    handle: (engine, [id], input, _request, principal) => engine.filterOptions(principal, id, input.filters),
  }),
  ...route('GET /api/dashboards/:id/sql', {
    permission: 'read',
    input: z.object({ widget: z.string().default(''), filters: filtersParam }),
    handle: (engine, [id], input, _request, principal) =>
      engine.widgetSql(principal, id, input.widget, input.filters),
  }),
  ...route('POST /api/dashboards/:id/explore', {
    permission: 'read',
    input: exploreInputSchema,
    handle: (engine, [id], input, _request, principal) => engine.explore(principal, id, input),
  }),
  ...route('POST /api/dashboards/:id/explore/rows', {
    permission: 'read',
    input: exploreRowsRequestSchema.extend({ browse: browseInputSchema.optional() }),
    handle: (engine, [id], input, _request, principal) => engine.exploreRows(principal, id, input),
  }),
  ...route('PUT /api/dashboards/:id/blocks/:id', {
    permission: 'edit',
    input: z.object({ markdown: z.string() }),
    handle: async (engine, [id, blockId], input, request, principal) => {
      const saved = await engine.editTextBlock(principal, id, blockId, input, { ifMatch: ifMatch(request) })
      return { ...savedDashboard(saved), unresolved: saved.unresolved }
    },
  }),
  ...route('GET /api/dashboards/:id/draft', {
    permission: 'edit',
    input: z.object({ filters: filtersParam }),
    handle: (engine, [id], input, _request, principal) => engine.dashboardDraft(principal, id, input.filters),
  }),
  ...route('PUT /api/dashboards/:id/draft', {
    permission: 'edit',
    input: z.custom<DashboardDef>(),
    handle: (engine, [id], definition, request, principal) =>
      engine.replaceDashboardDraft(principal, id, definition, { ifMatch: ifMatch(request) }),
  }),
  ...route('POST /api/dashboards/:id/draft/save', {
    permission: 'edit',
    handle: (engine, [id], _input, _request, principal) => engine.saveDashboardDraft(principal, id),
  }),
  ...route('DELETE /api/dashboards/:id/draft', {
    permission: 'edit',
    handle: (engine, [id], _input, _request, principal) => engine.discardDashboardDraft(principal, id),
  }),
  ...route('PUT /api/dashboards/:id/title', {
    permission: 'edit',
    input: z.object({ title: z.string() }),
    handle: async (engine, [id], input, _request, principal) => {
      const { result, commit } = await engine.renameDashboard(principal, id, input.title)
      return { dashboard: result, commit }
    },
  }),
  ...route('POST /api/dashboards/:id/duplicate', {
    permission: 'edit',
    handle: async (engine, [id], _input, _request, principal) => {
      const { result, commit, head } = await engine.duplicateDashboard(principal, id)
      return { dashboard: result, commit, head }
    },
  }),
  ...route('PUT /api/dashboards/:id/folder', {
    permission: 'edit',
    input: z.object({ folderId: z.string().nullable() }).strict(),
    handle: async (engine, [id], input, _request, principal) => {
      const { result, commit, head } = await engine.moveDashboardToFolder(principal, id, input.folderId)
      return { folders: result, commit, head }
    },
  }),
  ...route('POST /api/dashboard-folders', {
    permission: 'edit',
    input: z
      .object({
        name: z.string(),
        color: z.string().optional(),
        dashboardId: z.string().optional(),
      })
      .strict(),
    handle: async (engine, _params, input, _request, principal) => {
      const { result, commit, head } = await engine.createDashboardFolder(principal, input)
      return { folder: result.folder, folders: result.folders, commit, head }
    },
  }),
  ...route('PUT /api/dashboard-folders/:id', {
    permission: 'edit',
    input: z
      .object({
        name: z.string().optional(),
        color: z.string().nullable().optional(),
      })
      .strict(),
    handle: async (engine, [id], input, _request, principal) => {
      const { result, commit, head } = await engine.updateDashboardFolder(principal, id, input)
      return { folder: result.folder, folders: result.folders, commit, head }
    },
  }),
  ...route('DELETE /api/dashboard-folders/:id', {
    permission: 'edit',
    handle: async (engine, [id], _input, _request, principal) => {
      const { result, commit, head } = await engine.deleteDashboardFolder(principal, id)
      return { folders: result, commit, head }
    },
  }),
  ...route('DELETE /api/dashboards/:id', {
    permission: 'edit',
    handle: async (engine, [id], _input, _request, principal) => {
      const { commit } = await engine.deleteDashboard(principal, id)
      return { commit }
    },
  }),
}
