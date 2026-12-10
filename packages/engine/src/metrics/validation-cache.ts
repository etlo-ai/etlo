import { resolveMetricDag } from './dag.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { mapBounded } from '../shared/concurrency.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import {
  isDerivedMetric,
  type DerivedMetricDef,
  type MetricDef,
  type MetricFiles,
  type SingleModelMetricDef,
} from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import { unknownIdError } from '../workspace/workspace.ts'
import {
  validateDerivedMetricExpression,
  validateSingleModelMetric,
  type MetricValidationResult,
  type ModelColumn,
} from './validation.ts'

const VALIDATION_CONCURRENCY = 12

interface ValidationCacheEntry {
  key: string
  result: MetricValidationResult
}

interface ModelSchemaSnapshot {
  revisionsKey: string
  columnsByModel: Map<string, readonly ModelColumn[]>
  columnNamesByModel: Map<string, readonly string[]>
}

function modelValidationKey(
  metric: SingleModelMetricDef,
  modelFile: ModelFile | undefined,
  revision: number | undefined,
): string {
  return JSON.stringify([metric, revision ?? null, modelFile?.sidecar ?? null])
}

function derivedExprValidationKey(metric: DerivedMetricDef): string {
  return JSON.stringify(['derived', metric.metrics, metric.sql])
}

export function modelRevisionsKey(revisions: ReadonlyMap<string, number>): string {
  const parts: string[] = []
  for (const [name, rev] of revisions) {
    if (name.startsWith('models.')) parts.push(`${name}=${rev}`)
  }
  parts.sort()
  return parts.join('|')
}

function dependentDerivedIds(changedId: string, metrics: readonly MetricDef[]): Set<string> {
  const affected = new Set<string>([changedId])
  let grew = true
  while (grew) {
    grew = false
    for (const metric of metrics) {
      if (!isDerivedMetric(metric) || affected.has(metric.id)) continue
      if (Object.values(metric.metrics).some((legId) => affected.has(legId))) {
        affected.add(metric.id)
        grew = true
      }
    }
  }
  return affected
}

export class MetricValidationStore {
  private readonly cache = new Map<string, ValidationCacheEntry>()
  private schemaCache: ModelSchemaSnapshot | null = null

  constructor(
    private readonly warehouse: Warehouse,
    private readonly mask: MaskSecrets,
  ) {}

  invalidate(id?: string) {
    if (id === undefined) {
      this.cache.clear()
      this.schemaCache = null
    } else {
      this.cache.delete(id)
    }
  }

  invalidateWithDependents(changedId: string, metrics: readonly MetricDef[]) {
    for (const id of dependentDerivedIds(changedId, metrics)) this.cache.delete(id)
  }

  async modelSchemas(revisions: ReadonlyMap<string, number>): Promise<ModelSchemaSnapshot> {
    const revKey = modelRevisionsKey(revisions)
    if (this.schemaCache !== null && this.schemaCache.revisionsKey === revKey) return this.schemaCache
    const tables = await this.warehouse.tables({ schema: 'models' })
    const columnsByModel = new Map<string, readonly ModelColumn[]>()
    const columnNamesByModel = new Map<string, readonly string[]>()
    for (const entry of tables) {
      columnsByModel.set(entry.table, entry.columns)
      columnNamesByModel.set(
        entry.table,
        entry.columns.map((col) => col.name),
      )
    }
    this.schemaCache = { revisionsKey: revKey, columnsByModel, columnNamesByModel }
    return this.schemaCache
  }

  async validateSingleModel(
    metric: SingleModelMetricDef,
    modelsByName: ReadonlyMap<string, ModelFile>,
    prefetchedColumns?: readonly ModelColumn[],
  ): Promise<MetricValidationResult> {
    const modelFile = modelsByName.get(metric.model)
    if (!modelFile) {
      const known = [...modelsByName.keys()].sort()
      return { ok: false, problem: unknownIdError('model', metric.model, known).message }
    }
    return validateSingleModelMetric(this.warehouse, metric, modelFile, this.mask, prefetchedColumns)
  }

  async validateAllRaw(
    files: MetricFiles,
    modelsByName: ReadonlyMap<string, ModelFile>,
    revisions: ReadonlyMap<string, number>,
  ): Promise<{ valid: MetricDef[]; unreadableRaw: [string, string][] }> {
    const { singles, derived } = this.partitionAndPrune(files.metrics)
    const validById = new Map<string, MetricDef>()
    const unreadableById = new Map<string, string>(files.unreadable.map((entry) => [entry.id, entry.problem]))

    await this.validateSingles(singles, modelsByName, revisions, validById, unreadableById)
    await this.warmDerivedExpressions(derived)
    this.evaluateDerivedDag(derived, validById, unreadableById)

    return {
      valid: [...validById.values()].sort((a, b) => a.id.localeCompare(b.id)),
      unreadableRaw: [...unreadableById.entries()].sort(([a], [b]) => a.localeCompare(b)),
    }
  }

  private partitionAndPrune(metrics: readonly MetricDef[]) {
    const singles: SingleModelMetricDef[] = []
    const derived = new Map<string, DerivedMetricDef>()
    const activeIds = new Set<string>()
    for (const metric of metrics) {
      activeIds.add(metric.id)
      if (isDerivedMetric(metric)) derived.set(metric.id, metric)
      else singles.push(metric)
    }
    for (const cachedId of this.cache.keys()) {
      if (!activeIds.has(cachedId)) this.cache.delete(cachedId)
    }
    return { singles, derived }
  }

  private async validateSingles(
    singles: readonly SingleModelMetricDef[],
    modelsByName: ReadonlyMap<string, ModelFile>,
    revisions: ReadonlyMap<string, number>,
    validById: Map<string, MetricDef>,
    unreadableById: Map<string, string>,
  ) {
    const uncached: { metric: SingleModelMetricDef; key: string }[] = []
    for (const metric of singles) {
      const modelFile = modelsByName.get(metric.model)
      const key = modelValidationKey(metric, modelFile, revisions.get(`models.${metric.model}`))
      const cached = this.cache.get(metric.id)
      if (cached && cached.key === key) {
        if (cached.result.ok) validById.set(metric.id, metric)
        else unreadableById.set(metric.id, cached.result.problem)
      } else {
        uncached.push({ metric, key })
      }
    }
    if (uncached.length === 0) return
    const { columnsByModel } = await this.modelSchemas(revisions)
    const checked = await mapBounded(uncached, VALIDATION_CONCURRENCY, async ({ metric, key }) => {
      const result = await this.validateSingleModel(metric, modelsByName, columnsByModel.get(metric.model))
      this.cache.set(metric.id, { key, result })
      return { metric, result }
    })
    for (const { metric, result } of checked) {
      if (result.ok) validById.set(metric.id, metric)
      else unreadableById.set(metric.id, result.problem)
    }
  }

  private async warmDerivedExpressions(derived: ReadonlyMap<string, DerivedMetricDef>) {
    const uncached: { metric: DerivedMetricDef; key: string }[] = []
    for (const metric of derived.values()) {
      const key = derivedExprValidationKey(metric)
      const cached = this.cache.get(metric.id)
      if (!cached || cached.key !== key) uncached.push({ metric, key })
    }
    if (uncached.length === 0) return
    await mapBounded(uncached, VALIDATION_CONCURRENCY, async ({ metric, key }) => {
      const result = await validateDerivedMetricExpression(this.warehouse, metric, this.mask)
      this.cache.set(metric.id, { key, result })
    })
  }

  private evaluateDerivedDag(
    derived: ReadonlyMap<string, DerivedMetricDef>,
    validById: Map<string, MetricDef>,
    unreadableById: Map<string, string>,
  ) {
    const allKnown = new Map<string, MetricDef>([...validById, ...derived])
    const evaluated = new Set<string>(validById.keys())
    const visit = (id: string, stack: Set<string>): void => {
      if (evaluated.has(id) || unreadableById.has(id) || stack.has(id)) return
      const metric = derived.get(id)
      if (!metric) return
      stack.add(id)
      for (const legId of Object.values(metric.metrics)) {
        if (derived.has(legId) && !stack.has(legId)) visit(legId, stack)
      }
      stack.delete(id)
      this.recordDerivedOutcome(metric, allKnown, validById, unreadableById, evaluated)
    }
    for (const id of derived.keys()) visit(id, new Set())
  }

  private recordDerivedOutcome(
    metric: DerivedMetricDef,
    allKnown: ReadonlyMap<string, MetricDef>,
    validById: Map<string, MetricDef>,
    unreadableById: Map<string, string>,
    evaluated: Set<string>,
  ) {
    const dag = resolveMetricDag(metric.id, allKnown, unreadableById)
    if (!dag.ok) {
      unreadableById.set(metric.id, dag.problem)
      return
    }
    const exprResult = this.cache.get(metric.id)?.result
    if (exprResult && !exprResult.ok) {
      unreadableById.set(metric.id, exprResult.problem)
      return
    }
    validById.set(metric.id, metric)
    evaluated.add(metric.id)
  }
}
