import type { Timezone } from '@etlo/calendar'
import { hashKeyKeepingUtcKeys } from '../db/revisions.ts'
import type { ModelFile, ModelSidecar } from '../shared/model-checks.ts'

export function topologicalOrder(models: ModelFile[], deps: Map<string, string[]>) {
  const byName = new Map(models.map((model) => [model.name, model]))
  const ordered: ModelFile[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (name: string, path: string[]) => {
    if (state.get(name) === 'done') return
    if (state.get(name) === 'visiting') throw new Error(`Model cycle: ${[...path, name].join(' → ')}`)
    state.set(name, 'visiting')
    for (const dep of deps.get(name) ?? []) {
      const [schema, depName] = dep.split('.')
      if (schema === 'models' && depName && byName.has(depName)) visit(depName, [...path, name])
    }
    state.set(name, 'done')
    const model = byName.get(name)
    if (model) ordered.push(model)
  }
  for (const model of models) visit(model.name, [])
  return ordered
}

export function knownTables(models: ModelFile[], revisions: Map<string, number>) {
  const sourceTables = [...revisions.keys()].filter((name) => !name.startsWith('models.'))
  return [...sourceTables, ...models.map((model) => `models.${model.name}`)]
}

function sidecarKey(sidecar: ModelSidecar) {
  switch (sidecar.kind) {
    case 'none':
      return null
    case 'valid':
      if (sidecar.checks.length === 0 && sidecar.partitionBy === undefined) return null
      return sidecar.partitionBy === undefined
        ? { checks: sidecar.checks }
        : { checks: sidecar.checks, partitionBy: sidecar.partitionBy }
    case 'unreadable':
      return { unreadable: sidecar.problem }
  }
}

export function modelDefinitionKey(model: ModelFile, timezone: Timezone) {
  const extra = sidecarKey(model.sidecar)
  return hashKeyKeepingUtcKeys(extra === null ? [model.sql] : [model.sql, extra], timezone)
}

export function modelInputKey(
  model: ModelFile,
  dependencies: string[],
  revisions: Map<string, number>,
  timezone: Timezone,
) {
  const depRevisions = dependencies.map((dep) => [dep, revisions.get(dep) ?? 0])
  const extra = sidecarKey(model.sidecar)
  const parts = extra === null ? [model.sql, depRevisions] : [model.sql, extra, depRevisions]
  return hashKeyKeepingUtcKeys(parts, timezone)
}
