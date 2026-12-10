import type { Principal } from './auth/principal.ts'
import {
  createDashboardFolder,
  deleteDashboardFolder,
  moveDashboardToFolder,
  updateDashboardFolder,
} from './workspace/dashboard-folders.ts'
import type { ProjectChanges } from './workspace/project-change.ts'
import { PROJECT_FILE } from './workspace/project-file.ts'
import { unknownIdError, type Workspace } from './workspace/workspace.ts'

async function assertKnownDashboard(workspace: Workspace, id: string): Promise<string> {
  const files = await workspace.dashboardFiles()
  const match = files.dashboards.find((dashboard) => dashboard.id === id)
  if (match) return match.title
  if (files.unreadable.some((dashboard) => dashboard.id === id)) return id
  throw unknownIdError(
    'dashboard',
    id,
    files.dashboards.map((dashboard) => dashboard.id),
  )
}

export async function createDashboardFolderChange(
  workspace: Workspace,
  changes: ProjectChanges,
  by: Principal['subject'],
  input: { name: string; color?: string; dashboardId?: string },
) {
  if (input.dashboardId !== undefined) await assertKnownDashboard(workspace, input.dashboardId)
  const preview = createDashboardFolder(await workspace.dashboardFolders(), input)
  return changes.make({
    paths: [PROJECT_FILE],
    scopes: ['folders'],
    message: `Created folder ${preview.folder.name}`,
    by,
    run: async () => {
      if (input.dashboardId !== undefined) await assertKnownDashboard(workspace, input.dashboardId)
      const created = createDashboardFolder(await workspace.dashboardFolders(), input)
      const folders = await workspace.saveDashboardFolders(created.folders)
      return { folder: created.folder, folders }
    },
  })
}

export async function updateDashboardFolderChange(
  workspace: Workspace,
  changes: ProjectChanges,
  by: Principal['subject'],
  id: string,
  patch: { name?: string; color?: string | null },
) {
  const current = await workspace.dashboardFolders()
  const before = current.find((folder) => folder.id === id)
  const preview = updateDashboardFolder(current, id, patch)
  const message =
    patch.name !== undefined && before && before.name !== preview.folder.name
      ? `Renamed folder: ${before.name} → ${preview.folder.name}`
      : `Updated folder ${preview.folder.name}`
  return changes.make({
    paths: [PROJECT_FILE],
    scopes: ['folders'],
    message,
    by,
    run: async () => {
      const updated = updateDashboardFolder(await workspace.dashboardFolders(), id, patch)
      const folders = await workspace.saveDashboardFolders(updated.folders)
      return { folder: updated.folder, folders }
    },
  })
}

export async function deleteDashboardFolderChange(
  workspace: Workspace,
  changes: ProjectChanges,
  by: Principal['subject'],
  id: string,
) {
  const preview = deleteDashboardFolder(await workspace.dashboardFolders(), id)
  return changes.make({
    paths: [PROJECT_FILE],
    scopes: ['folders'],
    message: `Removed folder ${preview.removed.name}`,
    by,
    run: async () => {
      const deleted = deleteDashboardFolder(await workspace.dashboardFolders(), id)
      return workspace.saveDashboardFolders(deleted.folders)
    },
  })
}

export async function moveDashboardToFolderChange(
  workspace: Workspace,
  changes: ProjectChanges,
  by: Principal['subject'],
  dashboardId: string,
  folderId: string | null,
) {
  const label = await assertKnownDashboard(workspace, dashboardId)
  const current = await workspace.dashboardFolders()
  moveDashboardToFolder(current, dashboardId, folderId)
  const targetName = folderId === null ? null : current.find((folder) => folder.id === folderId)?.name
  const message =
    targetName !== null && targetName !== undefined
      ? `Moved ${label} to ${targetName}`
      : `Removed ${label} from its folder`
  return changes.make({
    paths: [PROJECT_FILE],
    scopes: ['folders'],
    message,
    by,
    run: async () => {
      await assertKnownDashboard(workspace, dashboardId)
      const next = moveDashboardToFolder(await workspace.dashboardFolders(), dashboardId, folderId)
      return workspace.saveDashboardFolders(next)
    },
  })
}
