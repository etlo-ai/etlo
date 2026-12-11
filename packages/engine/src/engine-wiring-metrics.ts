import type { Readers } from './dashboards/readers.ts'
import type { MetaDatabase } from './db/meta/index.ts'
import type { Revisions } from './db/revisions.ts'
import type { Warehouse } from './db/warehouse.ts'
import {
  MetricCatalogPrewarmer,
  MetricLifecycle,
  MetricQueryRunner,
  MetricRollups,
  type MetricRollupsLimits,
} from './metrics/index.ts'
import { ModelRuntime } from './models/model-runtime.ts'
import type { Logger } from './shared/log.ts'
import type { MaskSecrets } from './shared/masking.ts'
import type { ProjectClock } from './workspace/project-clock.ts'
import type { Workspace } from './workspace/workspace.ts'
import type { StartupCatchUp } from './startup/catch-up.ts'

export interface WireMetricsInput {
  workspace: Workspace
  db: Warehouse
  meta: MetaDatabase
  revisions: Revisions
  projectClock: ProjectClock
  readers: Readers
  maskAll: MaskSecrets
  maskAllFingerprint: () => Promise<string>
  catchUp: StartupCatchUp
  failpoints: ConstructorParameters<typeof ModelRuntime>[0]['failpoints']
  log: Logger
  rollupLimits: MetricRollupsLimits | undefined
  isBusy: () => boolean
  onCheckpoint: () => void
}

export function wireMetricsAndRollups(input: WireMetricsInput) {
  const { workspace, db, meta, revisions, projectClock, readers, maskAll, catchUp, log } = input
  let catalogPrewarmer: MetricCatalogPrewarmer | undefined
  const rollups = new MetricRollups({
    warehouse: db,
    meta,
    revisions,
    workspace,
    projectClock,
    log,
    mask: maskAll,
    limits: input.rollupLimits,
  })
  const modelRuntime = new ModelRuntime({
    workspace,
    db,
    meta,
    revisions,
    projectClock,
    mask: maskAll,
    catchUp,
    failpoints: input.failpoints,
    onModelsRebuilt: async () => {
      await rollups.refresh()
      catalogPrewarmer?.schedule()
    },
    onCheckpoint: input.onCheckpoint,
  })
  const metrics = new MetricLifecycle({
    workspace,
    warehouse: db,
    revisions,
    models: modelRuntime,
    readers,
    mask: maskAll,
    maskFingerprint: input.maskAllFingerprint,
    beforeQuery: () => catchUp.waitForReady(),
    rollups,
  })
  const metricQuery = new MetricQueryRunner({
    warehouse: db,
    widgetCache: meta.widgetCache,
    revisions,
    projectClock,
    models: modelRuntime,
    metrics,
    mask: maskAll,
    beforeQuery: () => catchUp.waitForReady(),
  })
  catalogPrewarmer = new MetricCatalogPrewarmer({
    revisions,
    workspace,
    projectClock,
    metrics,
    metricQuery,
    isBusy: () => input.isBusy() || modelRuntime.isBusy,
    minModelRows: input.rollupLimits?.minModelRows,
  })
  return { rollups, modelRuntime, metrics, metricQuery, catalogPrewarmer }
}
