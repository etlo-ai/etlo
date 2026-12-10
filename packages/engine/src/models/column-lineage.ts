import { bindCheckThis } from '../db/model-staging.ts'
import type { MetaDatabase, ModelRecord, TablesStore } from '../db/meta/index.ts'
import { hashKey } from '../db/revisions.ts'
import { isRecord } from '../db/sql-ast-scope.ts'
import { astTableDependenciesFromParsed, type SqlAstStatement } from '../db/sql-ast.ts'
import { extractColumnLineage } from '../db/sql-column-lineage.ts'
import { ident, qualified } from '../db/sql.ts'
import type { ModelBuildState, SavedColumnDigest } from '../db/table-delta.ts'
import type { Warehouse, WarehouseTable } from '../db/warehouse.ts'
import type { ModelFile } from '../shared/model-checks.ts'

export interface WarehouseCatalog {
  tablesByKey: Map<string, WarehouseTable>
  tableColumns: Map<string, readonly string[]>
  rowCounts: ReadonlyMap<string, number>
}

export async function loadWarehouseCatalog(
  db: Warehouse,
  rowCounts: ReadonlyMap<string, number>,
): Promise<WarehouseCatalog> {
  const tables = await db.tables({ bookkeeping: true })
  const tablesByKey = new Map<string, WarehouseTable>()
  const tableColumns = new Map<string, readonly string[]>()
  for (const table of tables) {
    const key = `${table.schema}.${table.table}`.toLowerCase()
    tablesByKey.set(key, table)
    tableColumns.set(
      key,
      table.columns.map((col) => col.name),
    )
  }
  return { tablesByKey, tableColumns, rowCounts }
}

export async function refreshCatalogTable(
  db: Warehouse,
  catalog: WarehouseCatalog,
  schema: string,
  table: string,
  rowCounts: ReadonlyMap<string, number>,
): Promise<void> {
  catalog.rowCounts = rowCounts
  const key = `${schema}.${table}`.toLowerCase()
  const [found] = await db.tables({ schema, table, bookkeeping: true })
  if (!found) {
    catalog.tablesByKey.delete(key)
    catalog.tableColumns.delete(key)
    return
  }
  catalog.tablesByKey.set(key, found)
  catalog.tableColumns.set(
    key,
    found.columns.map((col) => col.name),
  )
}

export type ModelColumnReads =
  | { kind: 'columns'; byTable: ReadonlyMap<string, ReadonlySet<string>> }
  | { kind: 'all-columns' }

const PROJECTION_DIGEST_MAX_ROWS = 1_000_000

const SAFE_TABLE_REFS = new Set(['BASE_TABLE', 'JOIN', 'SUBQUERY'])
const SAFE_QUERY_NODES = new Set(['SELECT_NODE', 'SET_OPERATION_NODE', 'RECURSIVE_CTE_NODE'])

function hasUnsafeTableRef(ref: Record<string, unknown>): boolean {
  const type = typeof ref.type === 'string' ? ref.type : ''
  if (!SAFE_TABLE_REFS.has(type)) return true
  if (type === 'JOIN' && ref.ref_type === 'NATURAL') return true
  return ref.sample !== null && ref.sample !== undefined
}

function hasUnsafeModifier(modifier: unknown): boolean {
  if (!isRecord(modifier) || modifier.type !== 'DISTINCT_MODIFIER') return false
  return Array.isArray(modifier.distinct_on_targets) && modifier.distinct_on_targets.length > 0
}

function isUnsafeQueryNode(node: unknown): boolean {
  return isRecord(node) && typeof node.type === 'string' && !SAFE_QUERY_NODES.has(node.type)
}

function isUnsafeAstSelf(obj: Record<string, unknown>): boolean {
  if (obj.class === 'STAR' || obj.type === 'TABLE_FUNCTION') return true
  if (obj.sample !== null && obj.sample !== undefined) return true
  if (isRecord(obj.from_table) && hasUnsafeTableRef(obj.from_table)) return true
  if (obj.type === 'JOIN' && hasUnsafeTableRef(obj)) return true
  return isUnsafeQueryNode(obj.node)
}

function hasUnsafeAstObject(obj: Record<string, unknown>): boolean {
  if (isUnsafeAstSelf(obj)) return true
  if (Array.isArray(obj.modifiers) && obj.modifiers.some(hasUnsafeModifier)) return true
  return Object.values(obj).some(hasUnsafeAst)
}

function hasUnsafeAst(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUnsafeAst)
  if (isRecord(value)) return hasUnsafeAstObject(value)
  return false
}

function collectLineageReads(
  statements: readonly SqlAstStatement[],
  tableColumns: ReadonlyMap<string, readonly string[]>,
  byTable: Map<string, Set<string>>,
): boolean {
  if (statements.length !== 1 || hasUnsafeAst(statements)) return false
  const lineage = extractColumnLineage(statements, tableColumns)
  if (lineage.partial) return false
  for (const output of lineage.outputs) {
    for (const source of output.sources) addRead(byTable, source.table, source.column)
  }
  for (const filter of lineage.filters) addRead(byTable, filter.table, filter.column)
  return true
}

function addRead(byTable: Map<string, Set<string>>, table: string, column: string) {
  const key = table.toLowerCase()
  let set = byTable.get(key)
  if (!set) {
    set = new Set()
    byTable.set(key, set)
  }
  set.add(column.toLowerCase())
}

function hasAllSchemas(
  dependencies: readonly string[],
  tableColumns: ReadonlyMap<string, readonly string[]>,
): boolean {
  for (const dep of dependencies) {
    if (!tableColumns.has(dep.toLowerCase())) return false
  }
  return true
}

async function addSqlCheckReads(
  db: Warehouse,
  model: ModelFile,
  dependencies: readonly string[],
  tableColumns: ReadonlyMap<string, readonly string[]>,
  byTable: Map<string, Set<string>>,
): Promise<boolean> {
  if (model.sidecar.kind !== 'valid') return true
  for (const check of model.sidecar.checks) {
    if (check.kind !== 'sql') continue
    const bound = bindCheckThis(check.sql, model.name)
    const parsed = await db.parseSqlAst(bound)
    const checkDeps = await astTableDependenciesFromParsed(db, bound, parsed, dependencies)
    if (checkDeps.length === 0) continue
    if (parsed.kind !== 'parsed') return false
    if (!collectLineageReads(parsed.statements, tableColumns, byTable)) return false
  }
  return true
}

export async function extractModelColumnReads(
  db: Warehouse,
  model: ModelFile,
  dependencies: readonly string[],
  tableColumns: ReadonlyMap<string, readonly string[]>,
): Promise<ModelColumnReads> {
  const lowerSchemas = new Map<string, readonly string[]>()
  for (const [name, cols] of tableColumns) lowerSchemas.set(name.toLowerCase(), cols)
  if (!hasAllSchemas(dependencies, lowerSchemas)) return { kind: 'all-columns' }

  const parsed = await db.parseSqlAst(model.sql)
  if (parsed.kind !== 'parsed') return { kind: 'all-columns' }

  const byTable = new Map<string, Set<string>>()
  for (const dep of dependencies) byTable.set(dep.toLowerCase(), new Set())

  if (!collectLineageReads(parsed.statements, lowerSchemas, byTable)) return { kind: 'all-columns' }
  if (!(await addSqlCheckReads(db, model, dependencies, lowerSchemas, byTable))) {
    return { kind: 'all-columns' }
  }
  return { kind: 'columns', byTable }
}

async function computeProjectionDigest(
  db: Warehouse,
  table: WarehouseTable,
  columns: readonly string[],
): Promise<string | null> {
  const byLower = new Map(table.columns.map((col) => [col.name.toLowerCase(), col]))
  const matched = columns.map((name) => byLower.get(name.toLowerCase()))
  if (matched.some((col) => col === undefined)) return null
  const found = matched as WarehouseTable['columns']
  const ref = qualified(table.schema, table.table)
  if (found.length === 0) {
    const result = await db.select(`select count(*)::bigint as n from ${ref}`, 1)
    return `count:${String(result.rows[0]?.n ?? 0)}`
  }
  const shape = found.map((col) => `${col.name.toLowerCase()}:${col.type}`).join(',')
  const args = found.map((col) => ident(col.name)).join(', ')
  const result = await db.select(
    `select count(*)::bigint as n, coalesce(sum(hash(${args})), 0)::varchar as h from ${ref}`,
    1,
  )
  const row = result.rows[0]
  return `${String(row?.n ?? 0)}:${String(row?.h ?? '0')}/${hashKey(shape)}`
}

function lowerRevisionMap(entries: Iterable<readonly [string, number]> | undefined): Map<string, number> {
  const map = new Map<string, number>()
  if (!entries) return map
  for (const [name, rev] of entries) map.set(name.toLowerCase(), rev)
  return map
}

function reusableDigest(
  depKey: string,
  columns: readonly string[],
  revByLower: ReadonlyMap<string, number>,
  savedRevByLower: ReadonlyMap<string, number>,
  savedState: ModelBuildState | undefined,
): SavedColumnDigest | undefined {
  const saved = savedState?.columnDigests[depKey]
  const currentRev = revByLower.get(depKey)
  if (saved === undefined || currentRev === undefined) return undefined
  if (currentRev !== savedRevByLower.get(depKey)) return undefined
  return sameSorted(saved.columns, columns) ? saved : undefined
}

function eligibleDigestTable(
  catalog: WarehouseCatalog,
  depKey: string,
  colCount: number,
): WarehouseTable | undefined {
  const table = catalog.tablesByKey.get(depKey)
  if (!table || colCount >= table.columns.length) return undefined
  return (catalog.rowCounts.get(depKey) ?? 0) > PROJECTION_DIGEST_MAX_ROWS ? undefined : table
}

function precomputedDigest(
  precomputed: ReadonlyMap<string, SavedColumnDigest> | undefined,
  depKey: string,
  columns: readonly string[],
): SavedColumnDigest | undefined {
  const ready = precomputed?.get(depKey)
  return ready !== undefined && sameSorted(ready.columns, columns) ? ready : undefined
}

export async function computeModelColumnDigests(options: {
  db: Warehouse
  reads: ModelColumnReads
  catalog: WarehouseCatalog
  revisions?: ReadonlyMap<string, number>
  savedState?: ModelBuildState
  precomputed?: ReadonlyMap<string, SavedColumnDigest>
}): Promise<Record<string, SavedColumnDigest>> {
  const { db, reads, catalog, revisions, savedState, precomputed } = options
  if (reads.kind !== 'columns') return {}
  const revByLower = lowerRevisionMap(revisions)
  const savedRevByLower = lowerRevisionMap(savedState ? Object.entries(savedState.depRevisions) : undefined)
  const digests: Record<string, SavedColumnDigest> = {}
  const toCompute: { depKey: string; table: WarehouseTable; columns: string[] }[] = []
  for (const [depKey, colSet] of reads.byTable) {
    const table = eligibleDigestTable(catalog, depKey, colSet.size)
    if (!table) continue
    const columns = [...colSet].sort()
    const reused =
      precomputedDigest(precomputed, depKey, columns) ??
      reusableDigest(depKey, columns, revByLower, savedRevByLower, savedState)
    if (reused) digests[depKey] = reused
    else toCompute.push({ depKey, table, columns })
  }
  const computed = await Promise.all(
    toCompute.map(async ({ depKey, table, columns }) => ({
      depKey,
      columns,
      digest: await computeProjectionDigest(db, table, columns),
    })),
  )
  for (const { depKey, columns, digest } of computed) {
    if (digest !== null) digests[depKey] = { columns, digest }
  }
  return digests
}

export function retainUnchangedDigests(
  digests: Readonly<Record<string, SavedColumnDigest>>,
  dependencies: readonly string[],
  beforeRevisions: ReadonlyMap<string, number>,
  afterRevisions: ReadonlyMap<string, number>,
): Record<string, SavedColumnDigest> {
  const kept: Record<string, SavedColumnDigest> = {}
  for (const dep of dependencies) {
    if (afterRevisions.get(dep) !== beforeRevisions.get(dep)) continue
    const depKey = dep.toLowerCase()
    const digest = digests[depKey]
    if (digest !== undefined) kept[depKey] = digest
  }
  return kept
}

function sameSorted(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

interface DepUnchangedOptions {
  db: Warehouse
  dep: string
  oldRev: number
  newRev: number
  readCols: ReadonlySet<string>
  tables: TablesStore
  savedDigest: SavedColumnDigest | undefined
  tablesByKey: ReadonlyMap<string, WarehouseTable>
}

interface DepUnchangedResult {
  unchanged: boolean
  computedDigest?: { depKey: string; entry: SavedColumnDigest }
}

async function depUnchangedForReads(options: DepUnchangedOptions): Promise<DepUnchangedResult> {
  const { db, dep, oldRev, newRev, readCols, tables, savedDigest, tablesByKey } = options
  const delta = tables.changesSince(dep, oldRev, newRev)
  if (delta.kind === 'incremental' && delta.changedColumns !== 'all') {
    return { unchanged: !delta.changedColumns.some((col) => readCols.has(col)) }
  }
  if (!savedDigest) return { unchanged: false }
  const sorted = [...readCols].sort()
  if (!sameSorted(savedDigest.columns, sorted)) return { unchanged: false }
  const dot = dep.indexOf('.')
  if (dot <= 0 || dot === dep.length - 1) return { unchanged: false }
  const depKey = dep.toLowerCase()
  const table = tablesByKey.get(depKey)
  if (!table) return { unchanged: false }
  const current = await computeProjectionDigest(db, table, sorted)
  if (current === null) return { unchanged: false }
  return {
    unchanged: current === savedDigest.digest,
    computedDigest: { depKey, entry: { columns: sorted, digest: current } },
  }
}

function depRevisionsRecord(
  dependencies: readonly string[],
  revisions: ReadonlyMap<string, number>,
): Record<string, number> {
  const record: Record<string, number> = {}
  for (const dep of dependencies) record[dep] = revisions.get(dep) ?? 0
  return record
}

export function saveModelBuildState(options: {
  meta: MetaDatabase
  model: string
  definitionKey: string
  dependencies: readonly string[]
  revisions: ReadonlyMap<string, number>
  columnDigests: Record<string, SavedColumnDigest>
}) {
  options.meta.tables.saveModelState({
    model: options.model,
    definitionKey: options.definitionKey,
    depRevisions: depRevisionsRecord(options.dependencies, options.revisions),
    columnDigests: options.columnDigests,
  })
}

function changedDepInfo(
  dep: string,
  revisions: ReadonlyMap<string, number>,
  savedState: ModelBuildState,
  byTable: ReadonlyMap<string, ReadonlySet<string>>,
):
  | { kind: 'same' }
  | { kind: 'ineligible' }
  | { kind: 'check'; depKey: string; oldRev: number; newRev: number; readCols: ReadonlySet<string> } {
  const newRev = revisions.get(dep) ?? 0
  const oldRev = savedState.depRevisions[dep] ?? 0
  if (newRev === oldRev) return { kind: 'same' }
  const depKey = dep.toLowerCase()
  const readCols = oldRev > 0 && newRev > oldRev ? byTable.get(depKey) : undefined
  return readCols ? { kind: 'check', depKey, oldRev, newRev, readCols } : { kind: 'ineligible' }
}

async function canSkipByColumnLineage(options: {
  db: Warehouse
  reads: ModelColumnReads
  dependencies: readonly string[]
  revisions: ReadonlyMap<string, number>
  savedState: ModelBuildState
  tables: TablesStore
  tablesByKey: ReadonlyMap<string, WarehouseTable>
}): Promise<{ skip: boolean; computedDigests: Map<string, SavedColumnDigest> }> {
  const { db, reads, dependencies, revisions, savedState, tables, tablesByKey } = options
  const computedDigests = new Map<string, SavedColumnDigest>()
  if (reads.kind !== 'columns') return { skip: false, computedDigests }
  for (const dep of dependencies) {
    const info = changedDepInfo(dep, revisions, savedState, reads.byTable)
    if (info.kind === 'same') continue
    if (info.kind === 'ineligible') return { skip: false, computedDigests }
    const check = await depUnchangedForReads({
      db,
      dep,
      oldRev: info.oldRev,
      newRev: info.newRev,
      readCols: info.readCols,
      tables,
      savedDigest: savedState.columnDigests[info.depKey],
      tablesByKey,
    })
    if (check.computedDigest) computedDigests.set(check.computedDigest.depKey, check.computedDigest.entry)
    if (!check.unchanged) return { skip: false, computedDigests }
  }
  return { skip: true, computedDigests }
}

export async function checkUnreadColumnSkip(options: {
  db: Warehouse
  meta: MetaDatabase
  model: ModelFile
  dependencies: readonly string[]
  inputKey: string
  definitionKey: string
  revisions: ReadonlyMap<string, number>
  last: ModelRecord | undefined
  savedState: ModelBuildState | undefined
  catalog: WarehouseCatalog
}): Promise<
  | { kind: 'skipped'; last: ModelRecord }
  | { kind: 'build'; reads: ModelColumnReads; computedDigests: Map<string, SavedColumnDigest> }
> {
  const { db, meta, model, dependencies, inputKey, definitionKey, revisions, last, savedState, catalog } =
    options
  const reads = await extractModelColumnReads(db, model, dependencies, catalog.tableColumns)
  const eligible =
    last !== undefined &&
    last.error === null &&
    revisions.has(`models.${model.name}`) &&
    savedState !== undefined &&
    savedState.definitionKey === definitionKey
  if (!eligible) return { kind: 'build', reads, computedDigests: new Map() }
  const { skip, computedDigests } = await canSkipByColumnLineage({
    db,
    reads,
    dependencies,
    revisions,
    savedState,
    tables: meta.tables,
    tablesByKey: catalog.tablesByKey,
  })
  if (!skip) return { kind: 'build', reads, computedDigests }
  meta.models.save({ ...last, inputKey })
  meta.tables.saveModelState({
    ...savedState,
    depRevisions: depRevisionsRecord(dependencies, revisions),
  })
  return { kind: 'skipped', last }
}
