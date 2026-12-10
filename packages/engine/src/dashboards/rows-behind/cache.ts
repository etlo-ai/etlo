import type { Day, Timezone, Weekday } from '@etlo/calendar'
import { hashKey } from '../../db/revisions.ts'
import { astTableDependenciesForRevisions } from '../../db/sql-ast.ts'
import type { Warehouse } from '../../db/warehouse.ts'

const MAX_ROWS_BEHIND_ENTRIES = 64

export interface RowsBehindBrowseContext {
  readonly today: Day
  readonly timezone: Timezone
  readonly weekStart?: Weekday
  readonly revisions: ReadonlyMap<string, number>
}

export interface RowsBehindKeyInput {
  readonly sql: string
  readonly params: Record<string, string | number | boolean>
  readonly browse: unknown
}

export class RowsBehindCache {
  private readonly entries = new Map<string, unknown>()
  private readonly inFlight = new Map<string, Promise<unknown>>()

  constructor(private readonly maxEntries = MAX_ROWS_BEHIND_ENTRIES) {}

  async run<T>(
    db: Warehouse,
    input: RowsBehindKeyInput,
    context: RowsBehindBrowseContext,
    execute: () => Promise<T>,
  ): Promise<T> {
    const deps = await astTableDependenciesForRevisions(db, input.sql, context.revisions)
    if (deps.length === 0) return execute()
    const tableRevisions = deps.map((table) => [table, context.revisions.get(table) ?? 0] as const)
    const key = hashKey([
      tableRevisions,
      input.sql,
      input.params,
      input.browse ?? null,
      context.today,
      context.timezone,
      context.weekStart ?? null,
    ])
    const hit = this.entries.get(key)
    if (hit !== undefined) {
      this.entries.delete(key)
      this.entries.set(key, hit)
      return hit as T
    }
    const pending = this.inFlight.get(key)
    if (pending !== undefined) return pending as Promise<T>
    const work = execute().then((result) => {
      this.store(key, result)
      return result
    })
    const tracked = work.finally(() => {
      if (this.inFlight.get(key) === tracked) this.inFlight.delete(key)
    })
    this.inFlight.set(key, tracked)
    return tracked
  }

  private store(key: string, result: unknown) {
    this.entries.delete(key)
    this.entries.set(key, result)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}
