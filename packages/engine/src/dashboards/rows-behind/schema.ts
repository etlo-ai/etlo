import { hashKey } from '../../db/revisions.ts'
import { astStaticTableNames } from '../../db/sql-ast.ts'
import { stripTrailingSemicolons } from '../../db/sql.ts'
import type { Warehouse } from '../../db/warehouse.ts'
import type { QueryParams } from '../../shared/query-params.ts'
import type { QueryResult } from '../../shared/types.ts'

export type SchemaCacheScope =
  | { kind: 'none' }
  | { kind: 'revisions'; revisions: ReadonlyMap<string, number> }
  | { kind: 'fingerprints'; fingerprints: ReadonlyMap<string, string> }

export type SchemaInspectionTarget =
  | { kind: 'sql'; sql: string; params: QueryParams }
  | {
      kind: 'metric'
      knownColumns: QueryResult['columns'] | undefined
      fallbackSql: string
      fallbackParams: QueryParams
    }

const MAX_CACHED_ROW_SCHEMAS = 2_000
const rowSchemaCacheByDb = new WeakMap<Warehouse, Map<string, QueryResult['columns']>>()

function rowSchemaCacheFor(db: Warehouse): Map<string, QueryResult['columns']> {
  let cache = rowSchemaCacheByDb.get(db)
  if (!cache) {
    cache = new Map()
    rowSchemaCacheByDb.set(db, cache)
  }
  return cache
}

async function queryRowColumns(
  db: Warehouse,
  cleanSql: string,
  params: QueryParams,
): Promise<QueryResult['columns']> {
  const schema = await db.select(`SELECT * FROM (\n${cleanSql}\n) AS _r LIMIT 0`, 1, params)
  return schema.columns
}

function sortedParamTypes(params: QueryParams): [string, string][] {
  return Object.entries(params)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => [name, typeof value])
}

function lowerLookup<T>(map: ReadonlyMap<string, T>): Map<string, T> {
  const out = new Map<string, T>()
  for (const [key, value] of map) out.set(key.toLowerCase(), value)
  return out
}

function scopedDeps<T>(tables: readonly string[], versions: ReadonlyMap<string, T>): [string, T][] | null {
  const lower = lowerLookup(versions)
  const deps: [string, T][] = []
  for (const table of [...new Set(tables)].sort()) {
    const version = lower.get(table)
    if (version === undefined) return null
    deps.push([table, version])
  }
  return deps
}

async function buildCacheKey(
  db: Warehouse,
  cleanSql: string,
  params: QueryParams,
  scope: Exclude<SchemaCacheScope, { kind: 'none' }>,
): Promise<string | null> {
  const referenced = await astStaticTableNames(db, cleanSql)
  if (referenced === null) return null
  if (scope.kind === 'revisions') {
    if (referenced.size === 0) return null
    const deps = scopedDeps([...referenced], scope.revisions)
    return deps === null ? null : hashKey(['rev', cleanSql, deps, sortedParamTypes(params)])
  }
  const deps = scopedDeps([...referenced], scope.fingerprints)
  return deps === null ? null : hashKey(['fp', cleanSql, deps, sortedParamTypes(params)])
}

function storeCachedColumns(
  cache: Map<string, QueryResult['columns']>,
  key: string,
  columns: QueryResult['columns'],
): void {
  if (cache.size >= MAX_CACHED_ROW_SCHEMAS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, columns)
}

export async function inspectRowColumns(
  db: Warehouse,
  target: SchemaInspectionTarget,
  scope: SchemaCacheScope = { kind: 'none' },
): Promise<QueryResult['columns']> {
  if (target.kind === 'metric') {
    if (target.knownColumns !== undefined) return [...target.knownColumns]
    const clean = stripTrailingSemicolons(target.fallbackSql).trim()
    return queryRowColumns(db, clean, target.fallbackParams)
  }
  const clean = stripTrailingSemicolons(target.sql).trim()
  if (scope.kind === 'none') return queryRowColumns(db, clean, target.params)
  const cacheKey = await buildCacheKey(db, clean, target.params, scope)
  if (cacheKey === null) return queryRowColumns(db, clean, target.params)
  const cache = rowSchemaCacheFor(db)
  const hit = cache.get(cacheKey)
  if (hit !== undefined) return hit
  const columns = await queryRowColumns(db, clean, target.params)
  storeCachedColumns(cache, cacheKey, columns)
  return columns
}
