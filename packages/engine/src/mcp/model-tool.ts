import { z } from 'zod'
import type { Engine } from '../engine.ts'
import type { ModelChecksDetail } from '../shared/model-checks.ts'
import type { ModelDef } from '../shared/types.ts'
import { compactLineage, streamsByTable } from './lineage-tool.ts'
import type { McpServerTool } from './tools.ts'

const MAX_MODELS_PER_READ = 100

type ModelStatus = Awaited<ReturnType<Engine['modelStatuses']>>[number]
type ModelLineage = Omit<ReturnType<typeof compactLineage>, 'target'>

function buildOf(status: ModelStatus | undefined) {
  if (status?.error) return { build: 'failed' as const, builtAt: status.builtAt, error: status.error }
  if (status?.builtAt) return { build: 'built' as const, builtAt: status.builtAt }
  return { build: 'not-built' as const }
}

function sidecarMetadataFields(detail: ModelChecksDetail | undefined) {
  if (!detail) return {}
  return {
    ...(detail.description ? { description: detail.description } : {}),
    ...(detail.timeColumn ? { timeColumn: detail.timeColumn } : {}),
    ...(detail.dimensions ? { dimensions: detail.dimensions } : {}),
    ...(detail.notes ? { notes: detail.notes } : {}),
    ...(detail.partitionBy ? { partitionBy: detail.partitionBy } : {}),
  }
}

function modelOf(
  name: string,
  models: ReadonlyMap<string, ModelDef>,
  statuses: ModelStatus[],
  detail: ModelChecksDetail | undefined,
  lineage: ModelLineage | undefined,
) {
  const model = models.get(name)
  if (!model) {
    const known = [...models.keys()].join(', ') || 'none yet'
    return { name, build: 'unknown' as const, error: `Unknown model "${name}". Models: ${known}` }
  }
  const status = statuses.find((candidate) => candidate.name === name)
  return {
    name,
    table: `models.${name}`,
    sql: model.sql,
    ...sidecarMetadataFields(detail),
    ...buildOf(status),
    dependencies: status?.dependencies ?? [],
    ...(lineage ? { lineage } : {}),
  }
}

const getModelInput = z.object({
  names: z
    .array(z.string())
    .min(1)
    .max(MAX_MODELS_PER_READ)
    .describe('Model names, as get_workspace_context lists them; an unknown name errors only for its entry'),
})

export const getModelTool: McpServerTool<typeof getModelInput> = {
  name: 'get_model',
  description:
    "Read one or more models' SQL, partitionBy (when set for incremental partition rebuilds), and each model's build: built (with builtAt), failed (with the build error; it keeps serving its last good table, so its readers show stale numbers) or not-built, the tables it reads (dependencies), and its column-level lineage: each output column's upstream source columns (columns), the source tables upstream with their stream health and last successful sync, and the models, dashboard widgets and live values downstream that read it. A model is queried as models.<name>.",
  inputSchema: getModelInput,
  async execute({ names }, { engine, caller: { principal } }) {
    const [models, statuses, checks, sources] = await Promise.all([
      engine.modelList(principal),
      engine.modelStatuses(principal),
      engine.allModelChecks(principal),
      engine.sourceStatuses(principal),
    ])
    const byName = new Map(models.map((model) => [model.name, model]))
    const details = new Map(checks.map((detail) => [detail.model, detail]))
    const streams = streamsByTable(sources)
    const unique = [...new Set(names)]
    const validNames = unique.filter((candidate) => byName.has(candidate))
    const lineageEntries = await Promise.all(
      validNames.map(async (name) => {
        const { target: _target, ...lineage } = compactLineage(
          await engine.lineage(principal, `models.${name}`),
          streams,
        )
        return [name, lineage] as const
      }),
    )
    const lineages = new Map<string, ModelLineage>(lineageEntries)
    return {
      models: unique.map((name) => modelOf(name, byName, statuses, details.get(name), lineages.get(name))),
    }
  },
}
