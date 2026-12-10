import type { DuckDBConnection } from '@duckdb/node-api'
import {
  EVOLVE_EXTRA_COLUMN,
  evolveStreamLayout,
  MAX_EVOLVED_COLUMNS,
  widenColumnType,
  type ColumnType,
  type SchemaEvolution,
  type StreamLayout,
} from '@etlo/connector-sdk'
import type { DuckDB } from '../db/duckdb.ts'
import { ident } from '../db/sql.ts'
import type { DeleteHandling, WriteMode } from '../shared/types.ts'
import {
  DELETED_COLUMN,
  ERRORS_COLUMN,
  SYNCED_AT_COLUMN,
  evolvedColumnCapReached,
  evolvedColumnWidened,
  readAgain,
  type OpenOptions,
  type ShapeChanged,
} from './destination.ts'
import { createCurrentView } from './duckdb-landing.ts'
import {
  builtInMode,
  keyChangeOf,
  liveTypesOf,
  scheduledSnapshotOf,
  typeChangeOf,
} from './duckdb-state-store.ts'
import {
  BOOKKEEPING_COLUMNS,
  LandedTables,
  SEQ_COLUMN,
  type LandedStream,
  type LandedTable,
  type LiveTypes,
} from './landed-table.ts'
import { isColumnType } from './stored-value.ts'
import type { WidenedColumn } from './trace.ts'

const KEEPS_HISTORY: readonly WriteMode[] = ['append', 'append_history']

function cloneLiveTypes(live: LiveTypes | undefined) {
  const copy = new Map<string, Map<string, string>>()
  if (!live) return copy
  for (const [table, columns] of live) copy.set(table, new Map(columns))
  return copy
}

function initialEvolvedColumns(
  declaredColumns: ReadonlySet<string>,
  liveTable: ReadonlyMap<string, string> | undefined,
): Record<string, ColumnType> {
  if (!liveTable) return {}
  const evolved: Record<string, ColumnType> = {}
  for (const [name, type] of liveTable) {
    if (declaredColumns.has(name) || BOOKKEEPING_COLUMNS.includes(name) || !isColumnType(type)) continue
    evolved[name] = type
  }
  return evolved
}

export interface OpenedWriter {
  stream: LandedStream
  tables: LandedTables
  rebuiltFrom: WriteMode | undefined
  because: string | null
  evolver: DuckDBEvolver
}

function initialLayoutFor(
  layout: StreamLayout,
  declaredColumns: ReadonlySet<string>,
  live: LiveTypes | undefined,
  evolvesColumns: boolean,
) {
  if (!evolvesColumns || !live) return { layout, evolved: {} as Record<string, ColumnType> }
  const evolved = initialEvolvedColumns(declaredColumns, live.get(layout.table.name))
  const effective =
    Object.keys(evolved).length > 0 ? evolveStreamLayout(layout, { addColumns: evolved }) : layout
  return { layout: effective, evolved }
}

function openWriterPlan(
  layout: StreamLayout,
  options: OpenOptions,
  live: LiveTypes | undefined,
  keyChange: ShapeChanged | null,
  fresh: boolean,
  builtIn: WriteMode | undefined,
): OpenedWriter {
  const declaredColumns = new Set(Object.keys(layout.table.columns))
  const init = initialLayoutFor(layout, declaredColumns, live, options.evolvesColumns === true)
  const stream = { layout: init.layout, namespace: options.namespace }
  const stored = LandedTables.build(stream, options.mode, live, options.deletes)
  const followsShape = options.onShapeChange === 'read-again' && !KEEPS_HISTORY.includes(options.mode)
  const change = followsShape ? (keyChange ?? typeChangeOf(stored)) : null
  const readsAgain = change !== null && !fresh
  const tables = readsAgain ? LandedTables.build(stream, options.mode, undefined, options.deletes) : stored
  const evolver = new DuckDBEvolver(
    declaredColumns,
    readsAgain ? {} : init.evolved,
    cloneLiveTypes(readsAgain ? undefined : live),
    options.deletes,
  )
  return {
    stream,
    tables,
    rebuiltFrom: readsAgain ? options.mode : builtIn,
    because: change === null ? null : readAgain(layout.table.name, change),
    evolver,
  }
}

export interface EvolutionContext {
  db: DuckDB
  namespace: string
  stream: LandedStream
  landed: LandedTables
  mode: WriteMode
  rebuilt: boolean
  staged: number
  reconcile: boolean
  seenCreated: boolean
}

export interface EvolutionOutcome {
  stream: LandedStream
  landed: LandedTables
  seenCreated: boolean
  widened: WidenedColumn[]
  warnings: string[]
  liveTouched: boolean
}

export class DuckDBEvolver {
  private capWarned = false

  constructor(
    private readonly declaredColumns: ReadonlySet<string>,
    readonly initialColumns: Readonly<Record<string, ColumnType>>,
    private readonly liveSnapshot: Map<string, Map<string, string>>,
    private readonly deletes: DeleteHandling,
  ) {}

  async evolve(ctx: EvolutionContext, changes: SchemaEvolution): Promise<EvolutionOutcome | null> {
    const liveExists = ctx.mode !== 'overwrite' && !ctx.rebuilt
    const tableName = ctx.landed.own.layout.name
    const plan = planSchemaEvolution({
      changes,
      declaredColumns: this.declaredColumns,
      currentColumns: new Map(ctx.landed.own.columns),
      liveTable: this.liveSnapshot.get(tableName),
      liveExists,
    })
    if (plan.toAdd.length === 0 && plan.toWiden.length === 0) return null
    const stream = { ...ctx.stream, layout: evolveStreamLayout(ctx.stream.layout, plan.effectiveChanges) }
    if (liveExists) updateLiveSnapshot(this.liveSnapshot, tableName, plan)
    const landed = LandedTables.build(
      stream,
      ctx.mode,
      liveExists ? this.liveSnapshot : undefined,
      this.deletes,
    )
    const seenCreated = await ctx.db.write((conn) =>
      applyDuckDBEvolve(conn, {
        namespace: ctx.namespace,
        landed,
        plan,
        liveExists,
        history: ctx.mode === 'append_history',
        staged: ctx.staged,
        reconcile: ctx.reconcile,
        seenCreated: ctx.seenCreated,
      }),
    )
    const noted = evolutionWarnings(tableName, plan, this.capWarned)
    if (noted.hitCap) this.capWarned = true
    return {
      stream,
      landed,
      seenCreated,
      widened: plan.toWiden,
      warnings: noted.warnings,
      liveTouched: liveExists,
    }
  }
}

interface EvolutionPlan {
  toAdd: [string, ColumnType][]
  toWiden: WidenedColumn[]
  stageWiden: WidenedColumn[]
  effectiveChanges: SchemaEvolution
}

interface PlanOptions {
  changes: SchemaEvolution
  declaredColumns: ReadonlySet<string>
  currentColumns: ReadonlyMap<string, ColumnType>
  liveTable: ReadonlyMap<string, string> | undefined
  liveExists: boolean
}

interface PlanState {
  columns: Map<string, ColumnType>
  toAdd: [string, ColumnType][]
  toWiden: WidenedColumn[]
  stageWiden: WidenedColumn[]
  effectiveAdd: Record<string, ColumnType>
  effectiveWiden: Record<string, ColumnType>
}

function recordWiden(state: PlanState, column: string, from: ColumnType, to: ColumnType) {
  const entry = { column, from, to }
  state.toWiden.push(entry)
  state.stageWiden.push(entry)
  state.effectiveWiden[column] = to
  state.columns.set(column, to)
}

function planAddedColumn(
  state: PlanState,
  column: string,
  type: ColumnType,
  liveTable: ReadonlyMap<string, string> | undefined,
  liveExists: boolean,
) {
  const existing = state.columns.get(column)
  if (existing !== undefined) {
    const target = widenColumnType(existing, type)
    if (target !== existing) recordWiden(state, column, existing, target)
    return
  }
  const held = liveExists ? liveTable?.get(column) : undefined
  const target = held !== undefined && isColumnType(held) ? widenColumnType(held, type) : type
  if (held !== undefined && isColumnType(held) && target !== held) {
    state.toWiden.push({ column, from: held, to: target })
  }
  state.toAdd.push([column, target])
  state.effectiveAdd[column] = target
  state.columns.set(column, target)
}

function planWidenedColumn(state: PlanState, column: string, requested: ColumnType) {
  const existing = state.columns.get(column)
  if (existing === undefined) return
  const target = widenColumnType(existing, requested)
  if (target !== existing) recordWiden(state, column, existing, target)
}

function planSchemaEvolution({
  changes,
  declaredColumns,
  currentColumns,
  liveTable,
  liveExists,
}: PlanOptions): EvolutionPlan {
  const state: PlanState = {
    columns: new Map(currentColumns),
    toAdd: [],
    toWiden: [],
    stageWiden: [],
    effectiveAdd: {},
    effectiveWiden: {},
  }
  for (const [column, type] of Object.entries(changes.addColumns ?? {})) {
    if (!declaredColumns.has(column)) planAddedColumn(state, column, type, liveTable, liveExists)
  }
  for (const [column, requested] of Object.entries(changes.widenColumns ?? {})) {
    if (!declaredColumns.has(column)) planWidenedColumn(state, column, requested)
  }
  const effectiveChanges: SchemaEvolution = {
    ...(Object.keys(state.effectiveAdd).length > 0 ? { addColumns: state.effectiveAdd } : {}),
    ...(Object.keys(state.effectiveWiden).length > 0 ? { widenColumns: state.effectiveWiden } : {}),
  }
  return {
    toAdd: state.toAdd,
    toWiden: state.toWiden,
    stageWiden: state.stageWiden,
    effectiveChanges,
  }
}

function updateLiveSnapshot(
  snapshot: Map<string, Map<string, string>>,
  tableName: string,
  plan: EvolutionPlan,
) {
  const liveTable = snapshot.get(tableName) ?? new Map<string, string>()
  for (const [column, type] of plan.toAdd) liveTable.set(column, type)
  for (const { column, to } of plan.toWiden) liveTable.set(column, to)
  snapshot.set(tableName, liveTable)
}

function evolutionWarnings(tableName: string, plan: EvolutionPlan, capWarned: boolean) {
  const warnings = plan.toWiden.map(({ column, from, to }) =>
    evolvedColumnWidened(tableName, column, from, to),
  )
  const hitCap = !capWarned && plan.toAdd.some(([column]) => column === EVOLVE_EXTRA_COLUMN)
  if (hitCap) warnings.push(evolvedColumnCapReached(tableName, MAX_EVOLVED_COLUMNS, EVOLVE_EXTRA_COLUMN))
  return { warnings, hitCap }
}

function alterColumnTypeSql(tableSql: string, column: string, to: ColumnType): string {
  const name = ident(column)
  if (to === 'JSON') {
    return `alter table ${tableSql} alter column ${name} set data type JSON using to_json(${name})`
  }
  return `alter table ${tableSql} alter column ${name} set data type ${to}`
}

function rebuildStageSql(table: LandedTable, added: ReadonlySet<string>): string {
  const data = table.columns.map(([name, type]) =>
    added.has(name) ? `null::${type} as ${ident(name)}` : ident(name),
  )
  const bookkeeping = [
    ERRORS_COLUMN,
    SYNCED_AT_COLUMN,
    ...(table.role === 'own' ? [DELETED_COLUMN] : []),
    SEQ_COLUMN,
  ].map(ident)
  return `create or replace temp table ${ident(table.stageTableName)} as select ${[...data, ...bookkeeping].join(', ')} from ${table.stageSql}`
}

async function alterLiveTable(
  conn: DuckDBConnection,
  namespace: string,
  landed: LandedTables,
  plan: EvolutionPlan,
  history: boolean,
) {
  for (const [column, type] of plan.toAdd) {
    await conn.run(`alter table ${landed.own.liveSql} add column if not exists ${ident(column)} ${type}`)
  }
  for (const { column, to } of plan.toWiden) {
    await conn.run(alterColumnTypeSql(landed.own.liveSql, column, to))
  }
  if (history) await createCurrentView(conn, namespace, landed)
}

async function alterStageTable(
  conn: DuckDBConnection,
  own: LandedTable,
  plan: EvolutionPlan,
  staged: number,
) {
  for (const { column, to } of plan.stageWiden) {
    await conn.run(alterColumnTypeSql(own.stageSql, column, to))
  }
  if (plan.toAdd.length === 0) return
  if (staged === 0) await conn.run(own.createStage)
  else await conn.run(rebuildStageSql(own, new Set(plan.toAdd.map(([name]) => name))))
}

async function alterSeenTable(
  conn: DuckDBConnection,
  landed: LandedTables,
  plan: EvolutionPlan,
  seenCreated: boolean,
) {
  if (!seenCreated) {
    if (landed.seenKeys.length === 0) return false
    await conn.run(landed.createSeen)
    return true
  }
  for (const { column, to } of plan.toWiden) {
    if (landed.own.keyColumns.includes(column)) await conn.run(alterColumnTypeSql(landed.seen, column, to))
  }
  return true
}

interface ApplyEvolutionOptions {
  namespace: string
  landed: LandedTables
  plan: EvolutionPlan
  liveExists: boolean
  history: boolean
  staged: number
  reconcile: boolean
  seenCreated: boolean
}

async function applyDuckDBEvolve(conn: DuckDBConnection, options: ApplyEvolutionOptions): Promise<boolean> {
  const { namespace, landed, plan, liveExists, history, staged, reconcile, seenCreated } = options
  if (liveExists) await alterLiveTable(conn, namespace, landed, plan, history)
  await alterStageTable(conn, landed.own, plan, staged)
  if (!reconcile) return seenCreated
  return alterSeenTable(conn, landed, plan, seenCreated)
}

export async function prepareWriterOpen(
  conn: DuckDBConnection,
  layout: StreamLayout,
  options: OpenOptions,
  now: Date,
) {
  const builtIn = await builtInMode(conn, options.namespace, layout.table.name, options.mode)
  await conn.run(`create schema if not exists ${ident(options.namespace)}`)
  const keyChange = await keyChangeOf(conn, options.namespace, layout.table)
  const fresh = options.mode === 'overwrite' || builtIn !== undefined
  const live = fresh ? undefined : await liveTypesOf(conn, { layout, namespace: options.namespace })
  const opened = openWriterPlan(layout, options, live, keyChange, fresh, builtIn)
  const scheduled = await scheduledSnapshotOf(conn, opened.stream.layout, options, now)
  return { opened, live, keyChange, scheduled }
}
