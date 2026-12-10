import type { Timezone } from '@etlo/calendar'
import { hashKey } from '../db/revisions.ts'
import { astTableDependenciesForRevisions } from '../db/sql-ast.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { runSql, type BrowseInput, type BrowseResult } from './browse.ts'

const MAX_SQL_CACHE_ENTRIES = 32

const VOLATILE_SQL_PATTERN =
  /\b(?:now|current_timestamp|current_date|current_time|localtimestamp|localtime|random|setseed|uuid|gen_random_uuid|today|get_current_timestamp|clock_timestamp|transaction_timestamp|statement_timestamp|local_time)\b/i

export function isCacheableReadSql(sql: string): boolean {
  return !VOLATILE_SQL_PATTERN.test(sql)
}

export class SqlQueryCache {
  private readonly entries = new Map<string, BrowseResult>()
  private readonly inFlight = new Map<string, Promise<BrowseResult>>()

  constructor(private readonly maxEntries = MAX_SQL_CACHE_ENTRIES) {}

  async run(
    db: Warehouse,
    sql: string,
    input: BrowseInput,
    revisions: ReadonlyMap<string, number>,
    timezone: Timezone,
  ): Promise<BrowseResult> {
    if (!isCacheableReadSql(sql)) return runSql(db, sql, input)
    const deps = await astTableDependenciesForRevisions(db, sql, revisions)
    if (deps.length === 0) return runSql(db, sql, input)
    const tableRevisions = deps.map((table) => [table, revisions.get(table) ?? 0] as const)
    const key = hashKey([tableRevisions, sql, input, timezone])
    const hit = this.entries.get(key)
    if (hit !== undefined) {
      this.entries.delete(key)
      this.entries.set(key, hit)
      return hit
    }
    const pending = this.inFlight.get(key)
    if (pending !== undefined) return pending
    const work = runSql(db, sql, input).then((result) => {
      this.store(key, result)
      return result
    })
    const tracked = work.finally(() => {
      if (this.inFlight.get(key) === tracked) this.inFlight.delete(key)
    })
    this.inFlight.set(key, tracked)
    return tracked
  }

  private store(key: string, result: BrowseResult) {
    this.entries.delete(key)
    this.entries.set(key, result)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}
