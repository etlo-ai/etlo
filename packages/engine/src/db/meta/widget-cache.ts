import type { Database as Sqlite } from 'bun:sqlite'
import type { QueryResult } from '../../shared/types.ts'
import {
  type CachedPayload,
  decodeCachedJson,
  decodeWidgetResult,
  encodeWidgetResult,
} from './widget-cache-codec.ts'

export const VARIANT_MARK = '#'

const MAX_HOT_BYTES = 32 * 1024 * 1024
const MAX_SINGLE_HOT_BYTES = 8 * 1024 * 1024

export interface CachedWidget {
  ref: string
  key: string
  result: QueryResult
  computedAt: string
  durationMs: number
}

export interface CachedJson {
  ref: string
  key: string
  result: unknown
  computedAt: string
  durationMs: number
}

type HotCacheEntry =
  | { readonly kind: 'widget'; readonly entry: CachedWidget; readonly bytes: number }
  | { readonly kind: 'json'; readonly entry: CachedJson; readonly bytes: number }

interface RawCacheRow {
  result: CachedPayload
  computed_at: string
  duration_ms: number
}

const ESTIMATED_GZIP_EXPANSION = 6

function estimatePayloadBytes(raw: CachedPayload): number {
  if (typeof raw === 'string') return raw.length * 2
  return Math.max(256, raw.byteLength * ESTIMATED_GZIP_EXPANSION)
}

function refsStartingWith(prefix: string): [from: string, below: string] {
  const last = prefix.charCodeAt(prefix.length - 1)
  return [prefix, `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`]
}

export class WidgetCacheStore {
  private readonly hot = new Map<string, HotCacheEntry>()
  private hotBytes = 0
  private versionCounter = 0
  private readonly getStmt: ReturnType<Sqlite['prepare']>
  private readonly hasStmt: ReturnType<Sqlite['prepare']>
  private readonly upsertStmt: ReturnType<Sqlite['prepare']>

  constructor(private readonly db: Sqlite) {
    this.getStmt = db.prepare(
      'select result, computed_at, duration_ms from widget_cache where widget_ref = ? and key = ?',
    )
    this.hasStmt = db.prepare('select 1 as present from widget_cache where widget_ref = ? and key = ?')
    this.upsertStmt = db.prepare(
      `insert into widget_cache (widget_ref, key, result, computed_at, duration_ms) values (?, ?, ?, ?, ?)
       on conflict (widget_ref) do update set key = excluded.key, result = excluded.result,
         computed_at = excluded.computed_at, duration_ms = excluded.duration_ms`,
    )
  }

  get version(): number {
    return this.versionCounter
  }

  private hotGet(ref: string, key: string, kind: 'widget' | 'json'): HotCacheEntry | undefined {
    const existing = this.hot.get(ref)
    if (!existing || existing.kind !== kind || existing.entry.key !== key) return undefined
    this.hot.delete(ref)
    this.hot.set(ref, existing)
    return existing
  }

  private hotSet(ref: string, item: HotCacheEntry) {
    this.hotDelete(ref)
    if (item.bytes > MAX_SINGLE_HOT_BYTES) return
    while (this.hotBytes + item.bytes > MAX_HOT_BYTES && this.hot.size > 0) {
      const oldest = this.hot.keys().next().value
      if (oldest === undefined) break
      this.hotDelete(oldest)
    }
    this.hot.set(ref, item)
    this.hotBytes += item.bytes
  }

  private hotDelete(ref: string) {
    const existing = this.hot.get(ref)
    if (!existing) return
    this.hot.delete(ref)
    this.hotBytes -= existing.bytes
  }

  private hotDeleteRange(from: string, to: string) {
    for (const ref of this.hot.keys()) {
      if (ref >= from && ref < to) this.hotDelete(ref)
    }
  }

  private cached<T>(ref: string, key: string, decode: (raw: CachedPayload) => T) {
    const hit = (this.getStmt.get(ref, key) as RawCacheRow | null) ?? undefined
    return (
      hit && {
        ref,
        key,
        result: decode(hit.result),
        computedAt: hit.computed_at,
        durationMs: hit.duration_ms,
        bytes: estimatePayloadBytes(hit.result),
      }
    )
  }

  private write(entry: CachedJson, result: CachedPayload) {
    this.upsertStmt.run(entry.ref, entry.key, result, entry.computedAt, entry.durationMs)
    this.versionCounter++
  }

  cachedWidget(ref: string, key: string): CachedWidget | undefined {
    const warm = this.hotGet(ref, key, 'widget')
    if (warm && warm.kind === 'widget') return warm.entry
    const hit = this.cached(ref, key, decodeWidgetResult)
    if (!hit) return undefined
    const entry: CachedWidget = {
      ref: hit.ref,
      key: hit.key,
      result: hit.result,
      computedAt: hit.computedAt,
      durationMs: hit.durationMs,
    }
    this.hotSet(ref, { kind: 'widget', entry, bytes: hit.bytes })
    return entry
  }

  hasCachedWidget(ref: string, key: string): boolean {
    if (this.hotGet(ref, key, 'widget') !== undefined) return true
    return this.hasStmt.get(ref, key) !== null
  }

  saveWidget(entry: CachedWidget): void {
    const encoded = encodeWidgetResult(entry.result)
    this.write(entry, encoded)
    this.hotSet(entry.ref, { kind: 'widget', entry, bytes: estimatePayloadBytes(encoded) })
  }

  cachedJson(ref: string, key: string): CachedJson | undefined {
    const warm = this.hotGet(ref, key, 'json')
    if (warm && warm.kind === 'json') return warm.entry
    const hit = this.cached(ref, key, decodeCachedJson)
    if (!hit) return undefined
    const entry: CachedJson = {
      ref: hit.ref,
      key: hit.key,
      result: hit.result,
      computedAt: hit.computedAt,
      durationMs: hit.durationMs,
    }
    this.hotSet(ref, { kind: 'json', entry, bytes: hit.bytes })
    return entry
  }

  saveJson(entry: CachedJson): void {
    const encoded = Bun.gzipSync(JSON.stringify(entry.result))
    this.write(entry, encoded)
    this.hotSet(entry.ref, { kind: 'json', entry, bytes: estimatePayloadBytes(encoded) })
  }

  pruneWidgets(prefix: string, keep: number): void {
    const [from, to] = refsStartingWith(prefix)
    this.hotDeleteRange(from, to)
    this.versionCounter++
    if (keep <= 0) {
      this.db.query('delete from widget_cache where widget_ref >= ? and widget_ref < ?').run(from, to)
      return
    }
    this.db
      .query(
        `delete from widget_cache where widget_ref >= ? and widget_ref < ? and widget_ref not in (
           select widget_ref from widget_cache where widget_ref >= ? and widget_ref < ?
           order by computed_at desc limit ?)`,
      )
      .run(from, to, from, to, keep)
  }

  forgetWidgets(refs: string[]): void {
    this.db.transaction(() => {
      for (const ref of refs) {
        const [from, to] = refsStartingWith(`${ref}${VARIANT_MARK}`)
        this.hotDelete(ref)
        this.hotDeleteRange(from, to)
        this.db
          .query('delete from widget_cache where widget_ref = ? or (widget_ref >= ? and widget_ref < ?)')
          .run(ref, from, to)
      }
    })()
    this.versionCounter++
  }

  refs(): string[] {
    return this.db
      .query<{ widget_ref: string }, []>('select widget_ref from widget_cache order by widget_ref')
      .all()
      .map((row) => row.widget_ref)
  }

  stats(): { entries: number; bytes: number } {
    const row = this.db
      .query<{ entries: number; bytes: number }, []>(
        'select count(*) as entries, coalesce(sum(length(result)), 0) as bytes from widget_cache',
      )
      .get()
    return { entries: row?.entries ?? 0, bytes: row?.bytes ?? 0 }
  }

  clearAll(): number {
    this.hot.clear()
    this.hotBytes = 0
    this.versionCounter++
    return this.db.query('delete from widget_cache').run().changes
  }

  dashboardWidgetDurations(dashboardId: string): Map<string, number> {
    const prefix = `${dashboardId}/`
    const [from, to] = refsStartingWith(prefix)
    const rows = this.db
      .query<{ widget_ref: string; duration_ms: number }, [string, string, string]>(
        `select widget_ref, duration_ms from widget_cache
         where widget_ref >= ? and widget_ref < ? and instr(widget_ref, ?) = 0`,
      )
      .all(from, to, VARIANT_MARK)
    const durations = new Map<string, number>()
    for (const row of rows) {
      const widgetId = row.widget_ref.slice(prefix.length)
      if (widgetId !== '' && !widgetId.startsWith('filter:')) durations.set(widgetId, row.duration_ms)
    }
    return durations
  }
}
