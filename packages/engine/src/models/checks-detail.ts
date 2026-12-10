import { maskTextSafe, type MaskSecrets } from '../shared/masking.ts'
import { pickModelMetadata } from '../workspace/model-checks-file.ts'
import type {
  DashboardBlockedModel,
  ModelCheckRun,
  ModelChecksDetail,
  ModelFile,
  ModelMetadata,
} from '../shared/model-checks.ts'
import { maskCheckDefinitions } from './check-runner.ts'
import type { ModelStatus } from './model-builder.ts'
import { modelRepairMessage, type UpstreamSyncOutcome } from './repair.ts'

async function sidecarDetail(file: ModelFile, mask: MaskSecrets) {
  switch (file.sidecar.kind) {
    case 'none':
      return {
        definitions: [],
        partitionBy: undefined,
        metadata: {} as ModelMetadata,
        fallbackError: null,
        fallbackStatus: 'none' as const,
      }
    case 'valid':
      return {
        definitions: await maskCheckDefinitions(file.sidecar.checks, mask),
        partitionBy: file.sidecar.partitionBy,
        metadata: pickModelMetadata(file.sidecar),
        fallbackError: null,
        fallbackStatus: 'none' as const,
      }
    case 'unreadable':
      return {
        definitions: [],
        partitionBy: undefined,
        metadata: {} as ModelMetadata,
        fallbackError: await maskTextSafe(
          file.sidecar.problem,
          mask,
          'Model checks file is unreadable (details hidden because secrets could not be read)',
        ),
        fallbackStatus: 'blocked' as const,
      }
  }
}

export async function buildChecksDetail(
  file: ModelFile,
  run: ModelCheckRun | undefined,
  mask: MaskSecrets,
): Promise<ModelChecksDetail> {
  const { definitions, partitionBy, metadata, fallbackError, fallbackStatus } = await sidecarDetail(
    file,
    mask,
  )
  const partitionField = partitionBy === undefined ? {} : { partitionBy }
  if (!run) {
    return {
      model: file.name,
      status: fallbackStatus,
      heldLive: false,
      sidecarError: fallbackError,
      ranAt: null,
      durationMs: 0,
      definitions,
      checks: [],
      ...partitionField,
      ...metadata,
    }
  }
  return {
    model: file.name,
    status: run.status,
    heldLive: run.heldLive,
    sidecarError: run.sidecarError ?? fallbackError,
    ranAt: run.ranAt,
    durationMs: run.durationMs,
    definitions,
    checks: run.checks,
    ...partitionField,
    ...metadata,
  }
}

interface RepairRequestInput {
  name: string
  detail: ModelChecksDetail
  buildError: string | null
  statusHeldLive: boolean
  upstreamSyncs: UpstreamSyncOutcome[]
  mask: MaskSecrets
}

export async function maskedModelRepairMessage({
  name,
  detail,
  buildError,
  statusHeldLive,
  upstreamSyncs,
  mask,
}: RepairRequestInput): Promise<string> {
  const failingChecks = detail.checks.filter((check) => check.status !== 'passed')
  if (buildError === null && detail.sidecarError === null && failingChecks.length === 0) {
    throw new Error(`Model "${name}" has no build or check failure for the agent to fix`)
  }
  const raw = modelRepairMessage({
    model: name,
    buildError,
    heldLive: detail.heldLive || statusHeldLive,
    sidecarError: detail.sidecarError,
    failingChecks,
    upstreamSyncs,
  })
  const fallback = `Fix with agent: the model models.${name} failed (details hidden because workspace secrets could not be read).`
  return maskTextSafe(raw, mask, fallback)
}

export function blockedModelsFor(
  modelNames: readonly string[],
  modelStatuses: readonly ModelStatus[],
): DashboardBlockedModel[] {
  const byName = new Map(modelStatuses.map((status) => [status.name, status]))
  const blocked: DashboardBlockedModel[] = []
  for (const name of modelNames) {
    const status = byName.get(name)
    if (status?.checkStatus !== 'blocked') continue
    blocked.push({
      name,
      table: `models.${name}`,
      heldLive: status.heldLive,
      builtAt: status.builtAt,
    })
  }
  return blocked
}
