import type { Timezone } from '@etlo/calendar'
import type { DashboardRuntime } from './dashboards/dashboard-runtime.ts'
import type { DashboardStreamTailFrame, DashboardStreamWidgetFrame } from './dashboards/dashboard-stream.ts'
import { dashboardFilterCapabilities } from './dashboards/filter-capabilities.ts'
import { type FilterValues, readFilterValues } from './dashboards/filters.ts'
import { maskedProblems } from './dashboards/masked-errors.ts'
import type { WidgetResult } from './dashboards/widgets.ts'
import { blockedModelsFor } from './models/checks-detail.ts'
import type { ModelRuntime } from './models/model-runtime.ts'
import type { MaskSecrets } from './shared/masking.ts'
import type { DashboardBlockedModel } from './shared/model-checks.ts'
import type { DashboardDef, FilterCapabilities } from './shared/types.ts'
import type { SourceOverview } from './sync/sync-overview.ts'
import type { SyncService } from './sync/sync-service.ts'
import type { ProjectClock } from './workspace/project-clock.ts'

export type { DashboardStreamWidgetFrame }

export interface DashboardStreamMetaFrame {
  type: 'meta'
  dashboard: DashboardDef
  filterProblems: Record<string, string>
  filterCapabilities: FilterCapabilities
  sources: SourceOverview[]
  tables: string[]
  blockedModels: DashboardBlockedModel[]
  head: string | null
  timezone: Timezone
  widgets: WidgetResult[]
  unchanged: string[]
  cacheKeys: Record<string, string>
}

export type DashboardStreamFrame = DashboardStreamMetaFrame | DashboardStreamTailFrame

export interface DashboardStreamOptions {
  filters?: FilterValues
  priority?: readonly string[]
  known?: Readonly<Record<string, string>>
}

export interface OpenedDashboardStream {
  meta: DashboardStreamMetaFrame
  prebuiltNdjson?: Uint8Array<ArrayBuffer>
  streamWidgets: (onFrame: (frame: DashboardStreamTailFrame) => void, signal?: AbortSignal) => Promise<void>
}

export interface DashboardDependencies {
  tables: string[]
  models: string[]
  sources: string[]
}

export async function resolveDashboardDependencyMeta(
  models: Pick<ModelRuntime, 'currentStatuses'>,
  syncs: Pick<SyncService, 'statusesFor'>,
  dependencies: DashboardDependencies,
) {
  const [modelStatuses, sources] = await Promise.all([
    models.currentStatuses(),
    syncs.statusesFor(dependencies.sources),
  ])
  return {
    tables: dependencies.tables,
    sources,
    blockedModels: blockedModelsFor(dependencies.models, modelStatuses),
  }
}

export interface OpenDashboardStreamDeps {
  head: string | null
  dashboard: DashboardDef
  modelRuntime: Pick<ModelRuntime, 'currentStatuses'>
  dashboardRuntime: DashboardRuntime
  syncs: Pick<SyncService, 'statusesFor'>
  projectClock: ProjectClock
  mask: MaskSecrets
  verifyMaskReadable: () => Promise<void>
}

function maybePrebuildNdjson(
  dashboardRuntime: DashboardRuntime,
  snapshotKey: string | null,
  meta: DashboardStreamMetaFrame,
  options: DashboardStreamOptions,
  pendingCount: number,
): Uint8Array<ArrayBuffer> | undefined {
  if (pendingCount !== 0 || snapshotKey === null) return undefined
  if (Object.keys(options.known ?? {}).length > 0 || Object.keys(meta.filterProblems).length > 0) {
    return undefined
  }
  const bufferKey = `${snapshotKey}\0${meta.head ?? ''}\0${JSON.stringify(meta.sources)}\0${JSON.stringify(meta.blockedModels)}`
  return (
    dashboardRuntime.streamCache.getBuffer(bufferKey) ??
    dashboardRuntime.streamCache.encodeAndCacheBuffer(bufferKey, meta)
  )
}

export async function openDashboardStream(
  deps: OpenDashboardStreamDeps,
  options: DashboardStreamOptions = {},
): Promise<OpenedDashboardStream> {
  const { dashboard, head } = deps
  const { values, problems } = readFilterValues(dashboard.filters ?? [], options.filters)
  const filterProblems = await maskedProblems(problems, deps.mask)
  const planned = await deps.dashboardRuntime.planDashboardStream(
    dashboard,
    values,
    options.priority ?? [],
    options.known ?? {},
    deps.mask,
  )
  const { timezone } = deps.projectClock.timezone
  const [{ tables, sources, blockedModels }] = await Promise.all([
    resolveDashboardDependencyMeta(deps.modelRuntime, deps.syncs, planned.dependencies),
    planned.pendingCount > 0 ? deps.verifyMaskReadable() : Promise.resolve(),
  ])
  const filterCapabilities = dashboardFilterCapabilities(dashboard)
  const meta: DashboardStreamMetaFrame = {
    type: 'meta',
    dashboard,
    filterProblems,
    filterCapabilities,
    sources,
    tables,
    blockedModels,
    head,
    timezone,
    widgets: planned.widgets,
    unchanged: planned.unchanged,
    cacheKeys: planned.cacheKeys,
  }
  const prebuiltNdjson = maybePrebuildNdjson(
    deps.dashboardRuntime,
    planned.snapshotKey,
    meta,
    options,
    planned.pendingCount,
  )
  return { meta, prebuiltNdjson, streamWidgets: planned.stream }
}
