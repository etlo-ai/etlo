import { tool } from 'ai'
import { z } from 'zod'
import { assertPermission, type Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'

function updatePatch(name: string | undefined, color: string | null | undefined) {
  return {
    ...(name === undefined ? {} : { name }),
    ...(color === undefined ? {} : { color }),
  }
}

export function folderTools(engine: Engine, principal: Principal) {
  const inTurn = { changes: engine.turnChanges }

  return {
    save_dashboard_folder: tool({
      description:
        'Create (omit id, pass name) or update (pass id + name/color) a sidebar dashboard folder. Undone with turn.',
      inputSchema: z.object({
        id: z.string().optional(),
        name: z.string().optional(),
        color: z.string().nullable().optional().describe('6-digit hex tint, or null on update to clear'),
        dashboardId: z.string().optional().describe('Dashboard id to place when creating'),
      }),
      execute: async ({ id, name, color, dashboardId }) => {
        assertPermission(principal, 'edit')
        if (id !== undefined) {
          if (dashboardId !== undefined) {
            throw new Error(
              'save_dashboard_folder only accepts dashboardId when creating a folder; use move_dashboard_to_folder to move a dashboard into an existing folder',
            )
          }
          if (name === undefined && color === undefined) {
            throw new Error('Pass name or color to update a folder')
          }
          const updated = await engine.updateDashboardFolder(principal, id, updatePatch(name, color), inTurn)
          return { action: 'updated' as const, ...updated.result }
        }
        if (name === undefined) {
          throw new Error('Pass name to create a folder, or id with name/color to update one')
        }
        const created = await engine.createDashboardFolder(
          principal,
          {
            name,
            ...(color == null ? {} : { color }),
            ...(dashboardId === undefined ? {} : { dashboardId }),
          },
          inTurn,
        )
        return { action: 'created' as const, ...created.result }
      },
    }),

    move_dashboard_to_folder: tool({
      description: 'Move a dashboard into a folder (folderId) or ungroup it (null). Undone with turn.',
      inputSchema: z.object({
        dashboardId: z.string(),
        folderId: z.string().nullable(),
      }),
      execute: async ({ dashboardId, folderId }) => {
        const moved = await engine.moveDashboardToFolder(principal, dashboardId, folderId, inTurn)
        return { dashboardId, folderId, folders: moved.result }
      },
    }),

    delete_dashboard_folder: tool({
      description: 'Delete a sidebar folder; keeps its dashboards ungrouped. Undone with turn.',
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        const removed = await engine.deleteDashboardFolder(principal, id, inTurn)
        return { deleted: id, folders: removed.result }
      },
    }),
  }
}
