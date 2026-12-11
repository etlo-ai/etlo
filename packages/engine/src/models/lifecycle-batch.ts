import type { ModelMetadata } from '../shared/model-checks.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import { maskTextSafe } from '../shared/masking.ts'
import type { ModelDef } from '../shared/types.ts'
import type { SaveModelSidecarInput, Workspace } from '../workspace/workspace.ts'
import type { ModelStatus } from './model-builder.ts'
import type { ModelRuntime } from './model-runtime.ts'

export type SidecarSnapshot = { kind: 'none' } | { kind: 'text'; text: string } | { kind: 'unreadable' }

export interface ResolvedBatchModel {
  name: string
  sql: string
  sidecarInput: SaveModelSidecarInput
  effective: { partitionBy?: string; metadata: ModelMetadata }
  pureMetadata: boolean
  builtColumns: readonly { name: string; type: string; kind: string }[] | null
}

export interface BatchWriteDeps {
  workspace: Workspace
  models: ModelRuntime
  mask: MaskSecrets
  sqlMaskFallback: string
  snapshotSidecar: (name: string) => Promise<SidecarSnapshot>
  builtModelColumns: (name: string) => Promise<readonly { name: string; type: string; kind: string }[] | null>
  dropModelTable: (name: string) => Promise<void>
  assertSidecarColumns: (
    name: string,
    sql: string,
    effective: { partitionBy?: string; metadata: ModelMetadata },
    prefetchedColumns: readonly { name: string; type: string; kind: string }[] | null,
  ) => Promise<void>
}

interface ModelSnapshot {
  name: string
  previous: ModelDef | undefined
  previousSidecar: SidecarSnapshot
}

async function restoreSnapshot(workspace: Workspace, snap: ModelSnapshot) {
  if (snap.previous) {
    await workspace.saveModel(snap.previous)
    if (snap.previousSidecar.kind === 'none') {
      await workspace.writeRawModelChecksFile(snap.name, null)
    } else if (snap.previousSidecar.kind === 'text') {
      await workspace.writeRawModelChecksFile(snap.name, snap.previousSidecar.text)
    }
    return
  }
  if (snap.previousSidecar.kind === 'unreadable') {
    await workspace.deleteModelSql(snap.name)
    return
  }
  await workspace.deleteModel(snap.name)
}

async function restoreBatch(
  deps: BatchWriteDeps,
  snapshots: readonly ModelSnapshot[],
  rebuiltNames: ReadonlySet<string> = new Set(),
) {
  for (const snap of snapshots) await restoreSnapshot(deps.workspace, snap)
  const statuses = await deps.models.buildModels('retry')
  let droppedBlocked = false
  for (const name of rebuiltNames) {
    const status = statuses.find((s) => s.name === name)
    if (status?.checkStatus === 'blocked') {
      await deps.dropModelTable(name)
      droppedBlocked = true
    }
  }
  if (droppedBlocked) await deps.models.buildModels('retry')
}

export async function writeAndBuildModelBatch(
  deps: BatchWriteDeps,
  items: readonly ResolvedBatchModel[],
): Promise<{ rebuilt: ModelStatus[]; statuses: ModelStatus[]; ranChecks: string[] }> {
  const snapshots: ModelSnapshot[] = await Promise.all(
    items.map(async (item) => ({
      name: item.name,
      previous: await deps.workspace.model(item.name),
      previousSidecar: await deps.snapshotSidecar(item.name),
    })),
  )
  try {
    for (const item of items) {
      await deps.workspace.saveModel({ name: item.name, sql: item.sql }, item.sidecarInput)
    }
  } catch (caught) {
    await restoreBatch(deps, snapshots).catch(() => {})
    throw caught
  }
  const statuses = await deps.models.buildModels('retry')
  const rebuiltNames = new Set(statuses.filter((status) => status.rebuilt).map((status) => status.name))
  const failed = items
    .map((item) => statuses.find((built) => built.name === item.name))
    .find((status) => status?.error)
  if (failed?.error) {
    await restoreBatch(deps, snapshots, rebuiltNames)
    throw new Error(await maskTextSafe(failed.error, deps.mask, deps.sqlMaskFallback))
  }
  try {
    for (const item of items) {
      const builtCols = await deps.builtModelColumns(item.name)
      await deps.assertSidecarColumns(item.name, item.sql, item.effective, builtCols)
    }
  } catch (caught) {
    await restoreBatch(deps, snapshots, rebuiltNames).catch(() => {})
    throw caught
  }
  const ranChecks = statuses
    .filter((built) => built.build.kind === 'ran' && built.checkStatus !== 'none')
    .map((built) => built.name)
  return { rebuilt: statuses.filter((built) => built.rebuilt), statuses, ranChecks }
}
