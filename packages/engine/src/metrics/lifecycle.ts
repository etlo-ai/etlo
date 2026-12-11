import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { ModelRuntime } from '../models/model-runtime.ts'
import { maskManySafe, type MaskSecrets } from '../shared/masking.ts'
import {
  isDerivedMetric,
  leafModelsOfMetric,
  type MetricDef,
  type MetricFiles,
  type UnreadableMetric,
} from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import type { Reader, Readers } from '../shared/readers.ts'
import type { QueryResult } from '../shared/types.ts'
import { parseMetricDef } from '../workspace/metric-file.ts'
import type { ChangeContext, Deletion } from '../workspace/project-change.ts'
import { unknownIdError, validateId, type Workspace } from '../workspace/workspace.ts'
import { resolveMetricDag } from './dag.ts'
import { resolveLeafLeg, sharedDimensionsOf, type ResolvedLeafLeg } from './leg-join.ts'
import type { MetricRollups, RollupSnapshot } from './rollups/index.ts'
import { MetricValidationStore, modelRevisionsKey } from './validation-cache.ts'
import { validateDerivedMetricExpression, type MetricValidationResult } from './validation.ts'

const UNREADABLE_MASK_FALLBACK =
  'Metric definition is unreadable (details hidden because workspace secrets could not be read)'
const METRIC_TEXT_MASK_FALLBACK = 'Hidden (workspace secrets could not be read)'
const METRIC_SQL_MASK_FALLBACK = '-- SQL hidden because workspace secrets could not be read'

function collectMetricTextFields(metric: MetricDef, texts: string[], fallbacks: string[]) {
  texts.push(metric.label, metric.sql)
  fallbacks.push(METRIC_TEXT_MASK_FALLBACK, METRIC_SQL_MASK_FALLBACK)
  if (!isDerivedMetric(metric) && metric.rows !== undefined) {
    texts.push(metric.rows)
    fallbacks.push(METRIC_SQL_MASK_FALLBACK)
  }
  for (const text of [metric.description, metric.category, metric.unit, ...(metric.synonyms ?? [])]) {
    if (text !== undefined) {
      texts.push(text)
      fallbacks.push(METRIC_TEXT_MASK_FALLBACK)
    }
  }
}

function applyMaskedMetricFields(metric: MetricDef, take: (kind: 'text' | 'sql') => string): MetricDef {
  const masked: MetricDef = {
    ...metric,
    label: take('text'),
    sql: take('sql'),
  }
  if (!isDerivedMetric(masked) && masked.rows !== undefined) masked.rows = take('sql')
  if (masked.description !== undefined) masked.description = take('text')
  if (masked.category !== undefined) masked.category = take('text')
  if (masked.unit !== undefined) masked.unit = take('text')
  if (masked.synonyms !== undefined) masked.synonyms = masked.synonyms.map(() => take('text'))
  return masked
}

async function maskMetricDefsSafe(metrics: readonly MetricDef[], mask: MaskSecrets): Promise<MetricDef[]> {
  if (metrics.length === 0) return []
  const texts: string[] = []
  const fallbacks: string[] = []
  for (const metric of metrics) collectMetricTextFields(metric, texts, fallbacks)
  const masked = await maskManySafe(texts, mask, (i) => fallbacks[i] ?? METRIC_TEXT_MASK_FALLBACK)
  let index = 0
  return metrics.map((metric) =>
    applyMaskedMetricFields(
      metric,
      (kind) => masked[index++] ?? (kind === 'sql' ? METRIC_SQL_MASK_FALLBACK : METRIC_TEXT_MASK_FALLBACK),
    ),
  )
}

async function maskUnreadableProblems(
  entries: readonly [string, string][],
  mask: MaskSecrets,
): Promise<UnreadableMetric[]> {
  if (entries.length === 0) return []
  const masked = await maskManySafe(
    entries.map(([, problem]) => problem),
    mask,
    UNREADABLE_MASK_FALLBACK,
  )
  return entries.map(([id], index) => ({ id, problem: masked[index] ?? UNREADABLE_MASK_FALLBACK }))
}

export interface MetricLifecycleOptions {
  workspace: Workspace
  warehouse: Warehouse
  revisions: Revisions
  models: ModelRuntime
  readers: Readers
  mask: MaskSecrets
  maskFingerprint?: () => Promise<string>
  beforeQuery: () => Promise<void>
  rollups?: MetricRollups
}

export interface MetricResolutionContext {
  metricsById: ReadonlyMap<string, MetricDef>
  unreadableById: ReadonlyMap<string, string>
  modelsByName: ReadonlyMap<string, ModelFile>
  modelColumnsByName: ReadonlyMap<string, readonly string[]>
  modelColumnSchemasByName?: ReadonlyMap<string, QueryResult['columns']>
  rollups?: RollupSnapshot
}

export type MetricTimeInfo = { kind: 'column'; column: string } | { kind: 'derived' } | { kind: 'timeless' }
export interface MetricCatalog extends MetricFiles {
  readers: Record<string, Reader[]>
  dimensions: Record<string, string[]>
  leafModels: Record<string, string[]>
  time: Record<string, MetricTimeInfo>
}

function resolveMetricCatalogEntry(
  metric: MetricDef,
  metricsById: ReadonlyMap<string, MetricDef>,
  unreadableById: ReadonlyMap<string, string>,
  resolvedLeaves: ReadonlyMap<string, ResolvedLeafLeg>,
): { dimensions: string[]; time: MetricTimeInfo } {
  if (!isDerivedMetric(metric)) {
    const leaf = resolvedLeaves.get(metric.id)
    const time: MetricTimeInfo = leaf?.timeColumn
      ? { kind: 'column', column: leaf.timeColumn }
      : { kind: 'timeless' }
    return { dimensions: leaf ? [...leaf.dimensions.keys()] : [], time }
  }
  const dag = resolveMetricDag(metric.id, metricsById, unreadableById)
  if (!dag.ok) return { dimensions: [], time: { kind: 'timeless' } }
  const leaves = dag.leaves
    .map((leaf) => resolvedLeaves.get(leaf.id))
    .filter((leaf): leaf is ResolvedLeafLeg => leaf !== undefined)
  const allTimed =
    leaves.length === dag.leaves.length &&
    leaves.length > 0 &&
    leaves.every((leaf) => leaf.timeColumn !== null)
  return {
    dimensions: sharedDimensionsOf(leaves),
    time: allTimed ? { kind: 'derived' } : { kind: 'timeless' },
  }
}

function catalogMetadata(
  validated: MetricFiles,
  modelsByName: ReadonlyMap<string, ModelFile>,
): {
  dimensions: Record<string, string[]>
  leafModels: Record<string, string[]>
  time: Record<string, MetricTimeInfo>
} {
  const metricsById = new Map(validated.metrics.map((metric) => [metric.id, metric]))
  const unreadableById = new Map(validated.unreadable.map((entry) => [entry.id, entry.problem]))
  const resolvedLeaves = new Map<string, ResolvedLeafLeg>()
  for (const metric of validated.metrics) {
    if (isDerivedMetric(metric)) continue
    const modelFile = modelsByName.get(metric.model)
    if (modelFile) resolvedLeaves.set(metric.id, resolveLeafLeg(metric, modelFile))
  }
  const dimensions: Record<string, string[]> = {}
  const leafModels: Record<string, string[]> = {}
  const time: Record<string, MetricTimeInfo> = {}
  for (const metric of validated.metrics) {
    leafModels[metric.id] = [...leafModelsOfMetric(metric, metricsById)].sort()
    const resolved = resolveMetricCatalogEntry(metric, metricsById, unreadableById, resolvedLeaves)
    dimensions[metric.id] = resolved.dimensions
    time[metric.id] = resolved.time
  }
  return { dimensions, leafModels, time }
}

interface ValidatedSnapshot {
  key: string
  rawMetrics: MetricDef[]
  valid: MetricDef[]
  unreadableRaw: [string, string][]
  modelsByName: Map<string, ModelFile>
  metricsById: ReadonlyMap<string, MetricDef>
  catalogMeta?: ReturnType<typeof catalogMetadata>
  catalogCache?: { key: string; value: MetricCatalog }
}

export class MetricLifecycle {
  private readonly workspace: Workspace
  private readonly warehouse: Warehouse
  private readonly revisions: Revisions
  private readonly models: ModelRuntime
  private readonly readers: Readers
  private readonly mask: MaskSecrets
  private readonly maskFingerprint: (() => Promise<string>) | undefined
  private readonly beforeQuery: () => Promise<void>
  private readonly rollups: MetricRollups | undefined
  private readonly validation: MetricValidationStore
  private validatedSnapshot: ValidatedSnapshot | null = null
  private cachedModelSchemas: {
    key: string
    modelColumnsByName: ReadonlyMap<string, readonly string[]>
    modelColumnSchemasByName: ReadonlyMap<string, QueryResult['columns']>
  } | null = null

  constructor(options: MetricLifecycleOptions) {
    this.workspace = options.workspace
    this.warehouse = options.warehouse
    this.revisions = options.revisions
    this.models = options.models
    this.readers = options.readers
    this.mask = options.mask
    this.maskFingerprint = options.maskFingerprint
    this.beforeQuery = options.beforeQuery
    this.rollups = options.rollups
    this.validation = new MetricValidationStore(options.warehouse, options.mask)
  }

  invalidateCache(id?: string) {
    this.validatedSnapshot = null
    this.cachedModelSchemas = null
    this.validation.invalidate(id)
  }

  private invalidateWithDependents(changedId: string, metrics: readonly MetricDef[]) {
    this.validatedSnapshot = null
    this.cachedModelSchemas = null
    this.validation.invalidateWithDependents(changedId, metrics)
  }

  async list(): Promise<MetricFiles> {
    const { validated } = await this.loadValidated()
    return {
      metrics: await maskMetricDefsSafe(validated.metrics, this.mask),
      unreadable: validated.unreadable,
    }
  }

  async catalog(): Promise<MetricCatalog> {
    const { validated, modelsByName, rawMetrics, snap } = await this.loadValidated()
    let cacheKey: string | null = null
    if (this.maskFingerprint !== undefined) {
      const [dashboardsStamp, maskFp] = await Promise.all([
        this.workspace.dashboardsStamp(),
        this.maskFingerprint().catch(() => null),
      ])
      if (maskFp !== null) {
        cacheKey = `${dashboardsStamp}##${maskFp}`
        if (snap.catalogCache !== undefined && snap.catalogCache.key === cacheKey) {
          return snap.catalogCache.value
        }
      }
    }
    const ids = [
      ...validated.metrics.map((metric) => metric.id),
      ...validated.unreadable.map((entry) => entry.id),
    ]
    const readers = await this.readers.ofAllMetrics(ids, rawMetrics)
    snap.catalogMeta ??= catalogMetadata(validated, modelsByName)
    const { dimensions, leafModels, time } = snap.catalogMeta
    const metrics = await maskMetricDefsSafe(validated.metrics, this.mask)
    const result: MetricCatalog = Object.freeze({
      metrics,
      unreadable: validated.unreadable,
      readers,
      dimensions,
      leafModels,
      time,
    })
    if (cacheKey !== null) snap.catalogCache = { key: cacheKey, value: result }
    return result
  }

  async resolveWithContext(): Promise<{
    validated: MetricFiles
    modelsByName: Map<string, ModelFile>
    revisions: Map<string, number>
    rollups?: RollupSnapshot
  }> {
    const loaded = await this.loadValidated()
    const rollups = await this.rollups?.resolve(
      loaded.validated.metrics,
      loaded.modelsByName,
      loaded.revisions,
      { allowBuild: !this.models.isBusy },
    )
    return { ...loaded, ...(rollups ? { rollups } : {}) }
  }

  private async loadValidated() {
    await this.beforeQuery()
    await this.models.currentStatuses()
    return this.loadValidatedCore()
  }

  private async loadValidatedCore() {
    const [metricsStamp, modelsStamp, revisions] = await Promise.all([
      this.workspace.metricsStamp(),
      this.workspace.modelsStamp(),
      this.revisions.all(),
    ])
    const snapKey = `${metricsStamp}##${modelsStamp}##${modelRevisionsKey(revisions)}`
    if (this.validatedSnapshot !== null && this.validatedSnapshot.key === snapKey) {
      const snap = this.validatedSnapshot
      const unreadable =
        snap.unreadableRaw.length === 0 ? [] : await maskUnreadableProblems(snap.unreadableRaw, this.mask)
      return {
        validated: { metrics: snap.valid, unreadable },
        modelsByName: snap.modelsByName,
        rawMetrics: snap.rawMetrics,
        revisions,
        snap,
      }
    }
    const [files, modelFiles] = await Promise.all([this.workspace.metricFiles(), this.workspace.modelFiles()])
    const modelsByName = new Map(modelFiles.map((file) => [file.name, file]))
    const { valid, unreadableRaw } = await this.validation.validateAllRaw(files, modelsByName, revisions)
    const snap: ValidatedSnapshot = {
      key: snapKey,
      rawMetrics: files.metrics,
      valid,
      unreadableRaw,
      modelsByName,
      metricsById: new Map(valid.map((metric) => [metric.id, metric])),
    }
    this.validatedSnapshot = snap
    const unreadable =
      unreadableRaw.length === 0 ? [] : await maskUnreadableProblems(unreadableRaw, this.mask)
    return {
      validated: { metrics: valid, unreadable },
      modelsByName,
      rawMetrics: files.metrics,
      revisions,
      snap,
    }
  }

  private async cachedSchemasFor(revisions: ReadonlyMap<string, number>) {
    const schemaKey = modelRevisionsKey(revisions)
    if (this.cachedModelSchemas !== null && this.cachedModelSchemas.key === schemaKey) {
      return this.cachedModelSchemas
    }
    const { columnsByModel, columnNamesByModel } = await this.validation.modelSchemas(revisions)
    const entry = {
      key: schemaKey,
      modelColumnsByName: columnNamesByModel,
      modelColumnSchemasByName: new Map(
        [...columnsByModel.entries()].map(([name, cols]) => [name, [...cols]]),
      ),
    }
    this.cachedModelSchemas = entry
    return entry
  }

  async resolutionContext(): Promise<MetricResolutionContext> {
    const { validated, modelsByName, revisions, snap } = await this.loadValidatedCore()
    const [{ modelColumnsByName, modelColumnSchemasByName }, rollups] = await Promise.all([
      this.cachedSchemasFor(revisions),
      this.rollups?.resolve(validated.metrics, modelsByName, revisions, { allowBuild: !this.models.isBusy }),
    ])
    return {
      metricsById: snap.metricsById,
      unreadableById: new Map(validated.unreadable.map((entry) => [entry.id, entry.problem])),
      modelsByName,
      modelColumnsByName,
      modelColumnSchemasByName,
      ...(rollups ? { rollups } : {}),
    }
  }

  async getUnmaskedWithContext(id: string): Promise<{ metric: MetricDef; context: MetricResolutionContext }> {
    const { validated, modelsByName, revisions } = await this.loadValidated()
    const metric = this.findMetricIn(id, validated)
    const [{ columnsByModel, columnNamesByModel }, rollups] = await Promise.all([
      this.validation.modelSchemas(revisions),
      this.rollups?.resolve(validated.metrics, modelsByName, revisions, { allowBuild: !this.models.isBusy }),
    ])
    return {
      metric,
      context: {
        metricsById: new Map(validated.metrics.map((item) => [item.id, item])),
        unreadableById: new Map(validated.unreadable.map((entry) => [entry.id, entry.problem])),
        modelsByName,
        modelColumnsByName: columnNamesByModel,
        modelColumnSchemasByName: new Map(
          [...columnsByModel.entries()].map(([name, cols]) => [name, [...cols]]),
        ),
        ...(rollups ? { rollups } : {}),
      },
    }
  }

  async get(id: string): Promise<MetricDef> {
    return this.findMetricIn(id, await this.list())
  }

  private findMetricIn(id: string, files: MetricFiles): MetricDef {
    const bad = files.unreadable.find((entry) => entry.id === id)
    if (bad) throw new Error(bad.problem)
    const found = files.metrics.find((candidate) => candidate.id === id)
    if (!found) {
      throw unknownIdError(
        'metric',
        id,
        files.metrics.map((candidate) => candidate.id),
      )
    }
    return found
  }

  async save(input: unknown, { by, changes }: ChangeContext) {
    const metric = parseMetricDef(input)
    validateId(metric.id)
    if (isDerivedMetric(metric)) {
      for (const legId of Object.values(metric.metrics)) validateId(legId)
    } else {
      validateId(metric.model)
    }
    await this.beforeQuery()
    await this.models.currentStatuses()

    const message = `Saved metric ${metric.id}`
    const paths = [this.workspace.projectFile('metrics', metric.id)]
    const saved = await changes.make({
      paths,
      message,
      by,
      check: async () => {
        const checked = await this.validateForSave(metric)
        if (!checked.ok) throw new Error(checked.problem)
      },
      run: async () => {
        const before = await this.workspace.metricFiles()
        const written = await this.workspace.saveMetric(metric)
        this.invalidateWithDependents(metric.id, before.metrics)
        return written
      },
    })
    const [maskedMetric] = await maskMetricDefsSafe([saved.result], this.mask)
    return { ...saved, result: { metric: maskedMetric ?? saved.result } }
  }

  async readersOf(id: string) {
    validateId(id)
    const files = await this.workspace.metricFiles()
    const exists =
      files.metrics.some((metric) => metric.id === id) || files.unreadable.some((entry) => entry.id === id)
    if (!exists) {
      throw unknownIdError(
        'metric',
        id,
        files.metrics.map((metric) => metric.id),
      )
    }
    return this.readers.ofMetric(id)
  }

  async delete(id: string, { by, changes, readers }: Deletion) {
    validateId(id)
    const files = await this.workspace.metricFiles()
    const exists =
      files.metrics.some((metric) => metric.id === id) || files.unreadable.some((entry) => entry.id === id)
    if (!exists) {
      throw unknownIdError(
        'metric',
        id,
        files.metrics.map((metric) => metric.id),
      )
    }
    const message = `Removed metric ${id}`
    const paths = [this.workspace.projectFile('metrics', id)]
    const removed = await changes.make({
      paths,
      message,
      by,
      check: () => this.readers.requireConfirmedMetric(id, readers),
      run: () => this.workspace.deleteMetric(id),
    })
    this.invalidateWithDependents(id, files.metrics)
    return removed
  }

  private async validateForSave(metric: MetricDef): Promise<MetricValidationResult> {
    const [files, modelFiles, revisions] = await Promise.all([
      this.workspace.metricFiles(),
      this.workspace.modelFiles(),
      this.revisions.all(),
    ])
    const modelsByName = new Map(modelFiles.map((file) => [file.name, file]))
    if (!isDerivedMetric(metric)) {
      return this.validation.validateSingleModel(metric, modelsByName)
    }
    const { valid, unreadableRaw } = await this.validation.validateAllRaw(files, modelsByName, revisions)
    const unreadable = await maskUnreadableProblems(unreadableRaw, this.mask)
    const candidateMetrics = new Map<string, MetricDef>(valid.map((m) => [m.id, m]))
    const unreadableById = new Map<string, string>(
      unreadable.filter((u) => u.id !== metric.id).map((u) => [u.id, u.problem]),
    )
    candidateMetrics.set(metric.id, metric)
    const dag = resolveMetricDag(metric.id, candidateMetrics, unreadableById)
    if (!dag.ok) return dag
    const downstreamProblem = this.checkDownstreamDepth(metric.id, candidateMetrics, unreadableById)
    if (downstreamProblem !== null) return { ok: false, problem: downstreamProblem }
    return validateDerivedMetricExpression(this.warehouse, metric, this.mask)
  }

  private checkDownstreamDepth(
    changedId: string,
    candidateMetrics: ReadonlyMap<string, MetricDef>,
    unreadableById: ReadonlyMap<string, string>,
  ): string | null {
    for (const candidate of candidateMetrics.values()) {
      if (candidate.id === changedId || !isDerivedMetric(candidate)) continue
      const dag = resolveMetricDag(candidate.id, candidateMetrics, unreadableById)
      if (!dag.ok) return dag.problem
    }
    return null
  }
}
