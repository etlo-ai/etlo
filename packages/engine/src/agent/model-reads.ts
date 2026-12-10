import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import { namesOrNone } from './names.ts'

export const MAX_MODELS_PER_READ = 100

type ListedModel = Awaited<ReturnType<Engine['modelList']>>[number]

function modelDiagnostics(buildMs: number | undefined, lintWarnings: readonly unknown[]) {
  return {
    ...(buildMs !== undefined ? { buildMs } : {}),
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
  }
}

async function withChecks(
  engine: Engine,
  principal: Principal,
  model: ListedModel,
  buildMs: number | undefined,
  builtRows: number,
) {
  const detail = await engine.modelChecks(principal, model.name)
  const lintWarnings = await engine
    .lintModelSql(principal, {
      name: model.name,
      sql: model.sql,
      builtRows,
      partitionBy: detail.partitionBy ?? null,
    })
    .catch(() => [])
  return {
    name: model.name,
    sql: model.sql,
    ...(detail.description ? { description: detail.description } : {}),
    ...(detail.timeColumn ? { timeColumn: detail.timeColumn } : {}),
    ...(detail.dimensions ? { dimensions: detail.dimensions } : {}),
    ...(detail.notes ? { notes: detail.notes } : {}),
    ...(detail.partitionBy ? { partitionBy: detail.partitionBy } : {}),
    checks: detail.definitions,
    checkStatus: detail.status,
    ...(detail.heldLive ? { heldLive: true } : {}),
    ...(detail.sidecarError ? { sidecarError: detail.sidecarError } : {}),
    ...(detail.checks.length > 0 ? { checkOutcomes: detail.checks } : {}),
    ...modelDiagnostics(buildMs, lintWarnings),
  }
}

async function rowsByModel(engine: Engine, principal: Principal): Promise<Map<string, number>> {
  const entries = await engine.catalog(principal)
  const rows = new Map<string, number>()
  for (const entry of entries) {
    if (entry.table.startsWith('models.') && entry.rows !== null) {
      rows.set(entry.table.slice('models.'.length), entry.rows)
    }
  }
  return rows
}

async function modelDefinition(engine: Engine, principal: Principal, name: string) {
  const [models, timings, rows] = await Promise.all([
    engine.modelList(principal),
    engine.modelBuildTimings(principal),
    rowsByModel(engine, principal),
  ])
  const model = models.find((candidate) => candidate.name === name)
  if (!model) {
    const known = namesOrNone(models.map((candidate) => candidate.name))
    throw new Error(`Unknown model "${name}". Models: ${known}`)
  }
  return withChecks(engine, principal, model, timings.get(model.name), rows.get(model.name) ?? 0)
}

async function modelDefinitions(engine: Engine, principal: Principal, names: string[]) {
  const [models, timings, rows] = await Promise.all([
    engine.modelList(principal),
    engine.modelBuildTimings(principal),
    rowsByModel(engine, principal),
  ])
  const byName = new Map(models.map((candidate) => [candidate.name, candidate]))
  const known = namesOrNone(models.map((candidate) => candidate.name))
  const unique = [...new Set(names)]
  return {
    models: await Promise.all(
      unique.map((name) => {
        const model = byName.get(name)
        return model
          ? withChecks(engine, principal, model, timings.get(model.name), rows.get(model.name) ?? 0)
          : { name, error: `Unknown model "${name}". Models: ${known}` }
      }),
    ),
  }
}

export async function readModels(
  engine: Engine,
  principal: Principal,
  input: { name?: string; names?: string[] },
) {
  if (input.name !== undefined && input.names !== undefined) {
    throw new Error('Send either name or names, not both.')
  }
  if (input.names !== undefined) return modelDefinitions(engine, principal, input.names)
  if (input.name !== undefined) return modelDefinition(engine, principal, input.name)
  throw new Error('Send name (one model) or names (a list of models).')
}
