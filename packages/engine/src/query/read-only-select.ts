import { WAREHOUSE_CATALOGS } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { maskTextSafe, type MaskSecrets } from '../shared/masking.ts'
import { inRollupSchema, inSyncSchema } from '../shared/warehouse-names.ts'
import {
  type AstTableExtraction,
  type AstTableReference,
  extractTablesFromAst,
  type SqlAstResult,
} from '../db/sql-ast.ts'

export class QueryRefused extends Error {}

export type ReadOnlySelect = { kind: 'allowed'; tables: string[] } | { kind: 'refused'; reason: string }

const ALLOWED_TABLE_FUNCTIONS = new Set(['range', 'generate_series', 'unnest', 'json_each', 'json_tree'])

const DYNAMIC_SQL_FUNCTIONS = new Set(['query', 'query_table', 'json_execute_serialized_sql'])

const ENGINE_STATE_FUNCTIONS = new Set([
  'current_setting',
  'getenv',
  'getvariable',
  'nextval',
  'currval',
  'setseed',
])

const ENGINE_STATE_PREFIXES = ['duckdb_', 'pragma_', 'write_']

const TABLES_HINT = 'list_tables lists the source tables and models it can read.'

const refused = (reason: string): ReadOnlySelect => ({ kind: 'refused', reason })

const qualifiedName = ({ catalog, schema, table }: AstTableReference) =>
  [catalog, schema, table].filter((part) => part !== '').join('.')

function readsEngineState(name: string) {
  return ENGINE_STATE_FUNCTIONS.has(name) || ENGINE_STATE_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function functionRefusal(extracted: AstTableExtraction): ReadOnlySelect | null {
  const called = [...extracted.tableFunctions, ...extracted.functions]
  const dynamic = called.find((name) => DYNAMIC_SQL_FUNCTIONS.has(name))
  if (dynamic !== undefined) {
    return refused(
      `run_query refuses ${dynamic}(): it runs SQL built from text, which can't be checked before it runs. Write the SELECT itself instead.`,
    )
  }
  const state = called.find(readsEngineState)
  if (state !== undefined) {
    return refused(
      `run_query refuses ${state}(): it reads the engine's own settings or state, not workspace data.`,
    )
  }
  const qualified = extracted.qualifiedFunctions[0]
  if (qualified !== undefined) {
    return refused(
      `run_query refuses qualified function ${qualified}(): call SQL functions without a catalog or schema prefix.`,
    )
  }
  const tableFunction = extracted.tableFunctions.find((name) => !ALLOWED_TABLE_FUNCTIONS.has(name))
  if (tableFunction !== undefined) {
    const allowed = [...ALLOWED_TABLE_FUNCTIONS].join(', ')
    return refused(
      `run_query refuses the table function ${tableFunction}(); it reads only source tables and models, plus ${allowed}. ${TABLES_HINT}`,
    )
  }
  return null
}

function tableRefusal(reference: AstTableReference, known: ReadonlyMap<string, string>): string | null {
  if (inSyncSchema(reference.schema)) {
    return `run_query refuses ${qualifiedName(reference)}: ${reference.schema} is an internal sync schema holding Etlo's sync bookkeeping, not workspace data. ${TABLES_HINT}`
  }
  if (inRollupSchema(reference.schema)) {
    return `run_query refuses ${qualifiedName(reference)}: ${reference.schema} is an internal rollup schema, not workspace data. ${TABLES_HINT}`
  }
  const inWarehouse = reference.catalog === '' || WAREHOUSE_CATALOGS.has(reference.catalog)
  if (!inWarehouse || !known.has(`${reference.schema}.${reference.table}`)) {
    return `run_query reads only source tables and models, and ${qualifiedName(reference)} is neither. ${TABLES_HINT}`
  }
  return null
}

function readTables(extracted: AstTableExtraction, known: ReadonlyMap<string, string>): ReadOnlySelect {
  const tables = new Set<string>()
  for (const reference of extracted.references) {
    const reason = tableRefusal(reference, known)
    if (reason !== null) return refused(reason)
    const matched = known.get(`${reference.schema}.${reference.table}`)
    if (matched !== undefined) tables.add(matched)
  }
  return { kind: 'allowed', tables: [...tables].sort() }
}

export function readOnlySelect(parsed: SqlAstResult, knownTables: Iterable<string>): ReadOnlySelect {
  if (parsed.kind === 'error') {
    return refused(
      `run_query takes one DuckDB SELECT, and DuckDB doesn't read this SQL as one: ${parsed.message}. Send a single SELECT (WITH … SELECT is fine).`,
    )
  }
  if (parsed.statements.length !== 1) {
    return refused(
      `run_query takes exactly one SELECT statement, and this SQL has ${parsed.statements.length}. Send one per call.`,
    )
  }
  const extracted = extractTablesFromAst(parsed.statements)
  const functionReason = functionRefusal(extracted)
  if (functionReason) return functionReason
  if (extracted.shows.some((show) => !show.ofQuery)) {
    return refused(`run_query refuses SHOW: ${TABLES_HINT}`)
  }
  const known = new Map([...knownTables].map((table) => [table.toLowerCase(), table]))
  return readTables(extracted, known)
}

export async function checkWarehouseReadOnlySelect(db: Warehouse, sql: string, mask: MaskSecrets) {
  const [warehouseTables, parsed] = await Promise.all([db.tables({ bookkeeping: true }), db.parseSqlAst(sql)])
  const known = warehouseTables.map(({ schema, table }) => `${schema}.${table}`)
  const checked = readOnlySelect(parsed, known)
  if (checked.kind === 'refused') {
    throw new QueryRefused(await maskTextSafe(checked.reason, mask, 'Query refused.'))
  }
  if (parsed.kind === 'error') {
    throw new QueryRefused(await maskTextSafe(parsed.message, mask, 'Query refused.'))
  }
  return { warehouseTables, parsed, tables: checked.tables }
}
