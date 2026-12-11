import { errorMessage } from '@etlo/connector-sdk'
import type { MetaDatabase } from '../db/meta/index.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { maskTextSafe, type MaskSecrets } from '../shared/masking.ts'
import type {
  ModelCheckHealth,
  ModelCheckOutcome,
  ModelCheckRun,
  ModelDimensions,
  ModelMetadata,
} from '../shared/model-checks.ts'
import type { Readers } from '../shared/readers.ts'
import type { Timings } from '../shared/timings.ts'
import type { ModelDef } from '../shared/types.ts'
import { MODELS_SCHEMA } from '../shared/warehouse-names.ts'
import {
  parseModelChecks,
  parseModelDescription,
  parseModelDimensions,
  parseModelNotes,
  parsePartitionBy,
  parseTimeColumn,
  pickModelMetadata,
} from '../workspace/model-checks-file.ts'
import type { ChangeContext, Deletion, RebuildAfterCommit } from '../workspace/project-change.ts'
import {
  type SaveModelSidecarInput,
  unknownIdError,
  validateId,
  type Workspace,
} from '../workspace/workspace.ts'
import type { ModelStatus } from './model-builder.ts'
import { type SidecarSnapshot, writeAndBuildModelBatch } from './lifecycle-batch.ts'
import type { ModelRuntime } from './model-runtime.ts'

const modelTable = (name: string) => `models.${name}`
const SQL_MASK_FALLBACK = 'Model SQL is invalid (details hidden because workspace secrets could not be read)'

export interface SaveModelContext extends ChangeContext, SaveModelSidecarInput {}

export interface SaveModelBatchEntry extends SaveModelSidecarInput {
  name: string
  sql: string
}

interface DownstreamCheckSummary {
  model: string
  status: ModelCheckHealth
  heldLive: boolean
  sidecarError?: string
  checks: ModelCheckOutcome[]
}

export interface SaveModelResult extends ModelMetadata {
  table: string
  rows: number
  dependencies: string[]
  partitionBy?: string
  checks?: { status: ModelCheckHealth; outcomes: ModelCheckOutcome[] }
  downstreamChecks?: DownstreamCheckSummary[]
}

type ModelRefreshSnapshot = { timings: Pick<Timings, 'widgets'> }

export interface ModelLifecycleOptions {
  workspace: Workspace
  warehouse: Warehouse
  meta: MetaDatabase
  models: ModelRuntime
  readers: Readers
  mask: MaskSecrets
  rebuildAfterCommit: RebuildAfterCommit<ModelRefreshSnapshot>
  refreshAfterBuild: (committed: string, statuses: ModelStatus[]) => Promise<ModelRefreshSnapshot | null>
  beforeQuery: () => Promise<void>
}

function summarizeDownstreamCheck(run: ModelCheckRun): DownstreamCheckSummary {
  return {
    model: run.model,
    status: run.status,
    heldLive: run.heldLive,
    ...(run.sidecarError ? { sidecarError: run.sidecarError } : {}),
    checks: run.checks,
  }
}

export class ModelLifecycle {
  private readonly workspace: Workspace
  private readonly warehouse: Warehouse
  private readonly meta: MetaDatabase
  private readonly models: ModelRuntime
  private readonly readers: Readers
  private readonly mask: MaskSecrets
  private readonly rebuildAfterCommit: RebuildAfterCommit<ModelRefreshSnapshot>
  private readonly refreshAfterBuild: (
    committed: string,
    statuses: ModelStatus[],
  ) => Promise<ModelRefreshSnapshot | null>
  private readonly beforeQuery: () => Promise<void>

  constructor(options: ModelLifecycleOptions) {
    this.workspace = options.workspace
    this.warehouse = options.warehouse
    this.meta = options.meta
    this.models = options.models
    this.readers = options.readers
    this.mask = options.mask
    this.rebuildAfterCommit = options.rebuildAfterCommit
    this.refreshAfterBuild = options.refreshAfterBuild
    this.beforeQuery = options.beforeQuery
  }

  async save(name: string, sql: string, context: SaveModelContext) {
    validateId(name)
    const sidecarInput = parseSidecarInput(context)
    await this.beforeQuery()
    const [previous, existingChecks] = await Promise.all([
      this.workspace.model(name),
      this.workspace.modelChecks(name),
    ])
    const effective = effectiveSidecarFrom(existingChecks, sidecarInput)
    const builtColumns = isPureMetadataSave(previous, existingChecks, sql, sidecarInput, effective)
      ? await this.builtModelColumns(name)
      : null
    const pureMetadata = builtColumns !== null
    if (!pureMetadata) await this.assertSelectMasked(sql)
    await this.assertSidecarColumns(name, sql, effective, builtColumns)
    const message = `Saved model ${name}`
    const paths = [this.workspace.projectFile('models', name), this.workspace.modelChecksFile(name)]
    const built = await context.changes.make({
      paths,
      message,
      by: context.by,
      run: () => this.writeAndBuild(name, sql, sidecarInput),
    })
    const rebuilt =
      pureMetadata && built.result.rebuilt.length === 0
        ? null
        : await this.refreshAfterBuild(message, built.result.statuses)
    const result = this.describe(
      name,
      built.result.dependencies,
      built.result.ranChecks,
      effective.partitionBy,
      effective.metadata,
    )
    const models = built.result.rebuilt.map((status) => ({ name: status.name, build: status.build }))
    const work: Timings = { models, widgets: rebuilt?.timings.widgets ?? [] }
    return { ...built, result, work }
  }

  async saveBatch(entries: readonly SaveModelBatchEntry[], context: ChangeContext) {
    if (entries.length === 0) throw new Error('save_models needs at least one model')
    const seen = new Set<string>()
    const prepared = []
    for (const entry of entries) {
      validateId(entry.name)
      if (seen.has(entry.name)) {
        throw new Error(`Duplicate model "${entry.name}" in save_models; list each model once`)
      }
      seen.add(entry.name)
      const sidecarInput = parseSidecarInput(entry)
      prepared.push({ name: entry.name, sql: entry.sql, sidecarInput })
    }
    await this.beforeQuery()
    const resolved = await Promise.all(
      prepared.map(async (item) => {
        const [previous, existingChecks] = await Promise.all([
          this.workspace.model(item.name),
          this.workspace.modelChecks(item.name),
        ])
        const effective = effectiveSidecarFrom(existingChecks, item.sidecarInput)
        const builtColumns = isPureMetadataSave(
          previous,
          existingChecks,
          item.sql,
          item.sidecarInput,
          effective,
        )
          ? await this.builtModelColumns(item.name)
          : null
        return { ...item, effective, pureMetadata: builtColumns !== null, builtColumns }
      }),
    )
    await this.prevalidateBatchItems(resolved)
    const names = resolved.map((item) => item.name)
    const message = `Saved models ${names.join(', ')}`
    const paths = resolved.flatMap((item) => [
      this.workspace.projectFile('models', item.name),
      this.workspace.modelChecksFile(item.name),
    ])
    const built = await context.changes.make({
      paths,
      message,
      by: context.by,
      run: () =>
        writeAndBuildModelBatch(
          {
            workspace: this.workspace,
            models: this.models,
            mask: this.mask,
            sqlMaskFallback: SQL_MASK_FALLBACK,
            snapshotSidecar: (name) => this.snapshotSidecar(name),
            builtModelColumns: (name) => this.builtModelColumns(name),
            dropModelTable: async (name) => {
              await this.warehouse.dropTable(MODELS_SCHEMA, name)
              this.meta.tables.forgetTable(`${MODELS_SCHEMA}.${name}`)
            },
            assertSidecarColumns: (name, sql, effective, prefetched) =>
              this.assertSidecarColumns(name, sql, effective, prefetched),
          },
          resolved,
        ),
    })
    const allPureMetadata = resolved.every((item) => item.pureMetadata)
    const rebuilt =
      allPureMetadata && built.result.rebuilt.length === 0
        ? null
        : await this.refreshAfterBuild(message, built.result.statuses)
    const results = resolved.map((item) => {
      const status = built.result.statuses.find((s) => s.name === item.name)
      return this.describe(
        item.name,
        status?.dependencies ?? [],
        built.result.ranChecks,
        item.effective.partitionBy,
        item.effective.metadata,
      )
    })
    const models = built.result.rebuilt.map((status) => ({ name: status.name, build: status.build }))
    const work: Timings = { models, widgets: rebuilt?.timings.widgets ?? [] }
    return { ...built, result: results, work }
  }

  async delete(name: string, { by, changes, readers }: Deletion) {
    await this.requireModel(name)
    const message = `Removed model ${name}`
    const paths = [this.workspace.projectFile('models', name), this.workspace.modelChecksFile(name)]
    const removed = await changes.make({
      paths,
      message,
      by,
      check: () => this.readers.requireConfirmed(modelTable(name), [modelTable(name)], readers),
      run: () => this.workspace.deleteModel(name),
    })
    await this.rebuildAfterCommit(message)
    return removed
  }

  private async prevalidateBatchItems(
    resolved: readonly {
      name: string
      sql: string
      effective: { partitionBy?: string; metadata: ModelMetadata }
      pureMetadata: boolean
      builtColumns: readonly { name: string; type: string; kind: string }[] | null
    }[],
  ) {
    const hasSqlEdit = resolved.some((item) => !item.pureMetadata)
    for (const item of resolved) {
      if (!item.pureMetadata) {
        await this.assertSelectSyntaxMasked(item.sql)
      } else if (!hasSqlEdit) {
        await this.assertSidecarColumns(item.name, item.sql, item.effective, item.builtColumns)
      }
    }
  }

  private async assertSelectMasked(sql: string) {
    try {
      await this.warehouse.assertSelect(sql)
    } catch (caught) {
      throw new Error(await maskTextSafe(errorMessage(caught), this.mask, SQL_MASK_FALLBACK), {
        cause: caught,
      })
    }
  }

  private async assertSelectSyntaxMasked(sql: string) {
    const parsed = await this.warehouse.parseSqlAst(sql)
    if (parsed.kind === 'parsed' && parsed.statements.length === 1 && parsed.statements[0]?.node) {
      return
    }
    const raw = parsed.kind === 'error' ? parsed.message : 'Model SQL must be a single SELECT statement'
    throw new Error(await maskTextSafe(raw, this.mask, SQL_MASK_FALLBACK))
  }

  private async builtModelColumns(name: string) {
    try {
      const { columns } = await this.warehouse.select(`select * from ${modelTable(name)} limit 0`, 0)
      return columns
    } catch {
      return null
    }
  }

  private async assertSidecarColumns(
    name: string,
    sql: string,
    effective: { partitionBy?: string; metadata: ModelMetadata },
    prefetchedColumns: readonly { name: string; type: string; kind: string }[] | null = null,
  ) {
    const { partitionBy, metadata } = effective
    if (partitionBy === undefined && metadata.timeColumn === undefined && metadata.dimensions === undefined) {
      return
    }
    const columns = prefetchedColumns ?? (await this.dryRunColumns(sql))
    if (partitionBy !== undefined) {
      await this.assertTemporalColumn(name, columns, 'partitionBy', partitionBy)
    }
    if (metadata.timeColumn !== undefined) {
      await this.assertTemporalColumn(name, columns, 'timeColumn', metadata.timeColumn)
    }
    if (metadata.dimensions !== undefined) {
      await this.assertDimensionColumns(name, columns, metadata.dimensions)
    }
  }

  private async dryRunColumns(sql: string) {
    const cleaned = sql.trim().replace(/;\s*$/, '')
    try {
      const { columns } = await this.warehouse.select(`select * from (\n${cleaned}\n) limit 0`, 0)
      return columns
    } catch (caught) {
      throw new Error(await maskTextSafe(errorMessage(caught), this.mask, SQL_MASK_FALLBACK), {
        cause: caught,
      })
    }
  }

  private async assertTemporalColumn(
    name: string,
    columns: readonly { name: string; type: string; kind: string }[],
    field: 'partitionBy' | 'timeColumn',
    column: string,
  ) {
    const match = columns.find((col) => col.name.toLowerCase() === column.toLowerCase())
    if (!match) {
      const names = columns.map((col) => col.name).join(', ') || 'none'
      const raw = `Invalid ${field} "${column}": models.${name} has no column named "${column}" (columns: ${names}). Pick a DATE or TIMESTAMP column of the model, or pass ${field}: null to remove it.`
      throw new Error(await maskTextSafe(raw, this.mask, `Invalid ${field} column`))
    }
    if (match.kind !== 'date' && match.kind !== 'timestamp') {
      const raw = `Invalid ${field} "${column}": column "${match.name}" has type ${match.type}, which is not DATE or TIMESTAMP. Pick a DATE or TIMESTAMP column, or pass ${field}: null to remove it.`
      throw new Error(await maskTextSafe(raw, this.mask, `Invalid ${field} column type`))
    }
  }

  private async assertDimensionColumns(
    name: string,
    columns: readonly { name: string; type: string; kind: string }[],
    dimensions: ModelDimensions,
  ) {
    const byLower = new Set(columns.map((col) => col.name.toLowerCase()))
    const names = columns.map((col) => col.name).join(', ') || 'none'
    for (const [key, dim] of Object.entries(dimensions)) {
      const physical = dim.column ?? key
      if (!byLower.has(physical.toLowerCase())) {
        const raw = `Invalid dimension "${key}": models.${name} has no column named "${physical}" (columns: ${names}). Pick an output column of the model or set dimensions.${key}.column to the physical column name.`
        throw new Error(await maskTextSafe(raw, this.mask, 'Invalid dimension column'))
      }
    }
  }

  private async requireModel(name: string) {
    const model = await this.workspace.model(name)
    if (model) return model
    const models = await this.workspace.models()
    const known = models.map((candidate) => candidate.name)
    throw unknownIdError('model', name, known)
  }

  private async writeAndBuild(name: string, sql: string, sidecarInput: SaveModelSidecarInput) {
    const previous = await this.workspace.model(name)
    const previousSidecar = await this.snapshotSidecar(name)
    try {
      await this.workspace.saveModel({ name, sql }, sidecarInput)
    } catch (caught) {
      await this.restore(name, previous, previousSidecar).catch(() => {})
      throw caught
    }
    const statuses = await this.models.buildModels('retry')
    const status = statuses.find((built) => built.name === name)
    if (status?.error) {
      await this.restore(name, previous, previousSidecar)
      throw new Error(status.error)
    }
    const ranChecks = statuses
      .filter((built) => built.build.kind === 'ran' && built.checkStatus !== 'none')
      .map((built) => built.name)
    return {
      dependencies: status?.dependencies ?? [],
      rebuilt: statuses.filter((built) => built.rebuilt),
      statuses,
      ranChecks,
    }
  }

  private async snapshotSidecar(name: string): Promise<SidecarSnapshot> {
    try {
      const text = await this.workspace.rawModelChecksFile(name)
      return text === null ? { kind: 'none' } : { kind: 'text', text }
    } catch {
      return { kind: 'unreadable' }
    }
  }

  private async restore(
    name: string,
    previous: ModelDef | undefined,
    previousSidecar: { kind: 'none' } | { kind: 'text'; text: string } | { kind: 'unreadable' },
  ) {
    if (previous) {
      await this.workspace.saveModel(previous)
      if (previousSidecar.kind === 'none') {
        await this.workspace.writeRawModelChecksFile(name, null)
      } else if (previousSidecar.kind === 'text') {
        await this.workspace.writeRawModelChecksFile(name, previousSidecar.text)
      }
    } else if (previousSidecar.kind === 'unreadable') {
      await this.workspace.deleteModelSql(name)
    } else {
      await this.workspace.deleteModel(name)
    }
    await this.models.buildModels()
  }

  private describe(
    name: string,
    dependencies: string[],
    ranChecks: readonly string[],
    partitionBy: string | undefined,
    metadata: ModelMetadata,
  ): SaveModelResult {
    const table = modelTable(name)
    const tables = this.meta.tables.tables()
    const allRuns = this.meta.modelChecks.all()
    const stats = tables.find((candidate) => candidate.name === table)
    const runsByModel = new Map(allRuns.map((run) => [run.model, run]))
    const ownRun = runsByModel.get(name)
    const downstreamChecks = ranChecks
      .filter((model) => model !== name)
      .map((model) => runsByModel.get(model))
      .filter((run): run is ModelCheckRun => run !== undefined && run.status !== 'none')
      .map(summarizeDownstreamCheck)
    return {
      table,
      rows: stats?.rowCount ?? 0,
      dependencies,
      ...(partitionBy === undefined ? {} : { partitionBy }),
      ...metadata,
      ...(ownRun && ownRun.status !== 'none'
        ? { checks: { status: ownRun.status, outcomes: ownRun.checks } }
        : {}),
      ...(downstreamChecks.length > 0 ? { downstreamChecks } : {}),
    }
  }
}

function effectiveSidecarFrom(
  existing: Awaited<ReturnType<Workspace['modelChecks']>>,
  input: SaveModelSidecarInput,
): { partitionBy?: string; metadata: ModelMetadata } {
  const valid = existing.kind === 'valid' ? existing : undefined
  const partitionBy = mergeSidecarField(input.partitionBy, valid?.partitionBy)
  const metadata = pickModelMetadata({
    description: mergeSidecarField(input.description, valid?.description),
    timeColumn: mergeSidecarField(input.timeColumn, valid?.timeColumn),
    dimensions: mergeSidecarField(input.dimensions, valid?.dimensions),
    notes: mergeSidecarField(input.notes, valid?.notes),
  })
  return { ...(partitionBy === undefined ? {} : { partitionBy }), metadata }
}

const normalizeModelSql = (sql: string) => (sql.endsWith('\n') ? sql : `${sql}\n`)

function isPureMetadataSave(
  previous: ModelDef | undefined,
  existing: Awaited<ReturnType<Workspace['modelChecks']>>,
  sql: string,
  input: SaveModelSidecarInput,
  effective: { partitionBy?: string },
): boolean {
  if (!previous || normalizeModelSql(previous.sql) !== normalizeModelSql(sql)) return false
  if (existing.kind !== 'valid' && existing.kind !== 'none') return false
  if (input.checks !== undefined) return false
  const previousPartition = existing.kind === 'valid' ? existing.partitionBy : undefined
  return effective.partitionBy === previousPartition
}

function mergeSidecarField<T>(input: T | null | undefined, existing: T | undefined): T | undefined {
  if (input === null) return undefined
  if (input !== undefined) return input
  return existing
}

function parseField<T>(value: T | null | undefined, parse: (input: T) => T): T | null | undefined {
  if (value === undefined || value === null) return value
  return parse(value)
}

function parseSidecarInput(context: SaveModelSidecarInput): SaveModelSidecarInput {
  if (context.checks !== undefined && context.checks !== null) parseModelChecks(context.checks)
  return {
    ...(context.checks === undefined ? {} : { checks: context.checks }),
    ...(context.partitionBy === undefined
      ? {}
      : { partitionBy: parseField(context.partitionBy, parsePartitionBy) }),
    ...(context.description === undefined
      ? {}
      : { description: parseField(context.description, parseModelDescription) }),
    ...(context.timeColumn === undefined
      ? {}
      : { timeColumn: parseField(context.timeColumn, parseTimeColumn) }),
    ...(context.dimensions === undefined
      ? {}
      : { dimensions: parseField(context.dimensions, parseModelDimensions) }),
    ...(context.notes === undefined ? {} : { notes: parseField(context.notes, parseModelNotes) }),
  }
}
