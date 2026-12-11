import { MONDAY, weekdayOfWeekStart, type Timezone, type Weekday } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import type { LocalTimeDefinition } from '../db/local-time.ts'
import { VARIANT_MARK, type WidgetCacheStore } from '../db/meta/index.ts'
import { hashKey, hashKeyKeepingUtcKeys } from '../db/revisions.ts'
import { astTableDependenciesForRevisions } from '../db/sql-ast.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { selectCompiled } from '../metrics/index.ts'
import type { RunMoment } from '../shared/clock.ts'
import { AbortableSingleflight } from '../shared/singleflight.ts'
import type { QueryResult, WidgetDef } from '../shared/types.ts'
import { emptyQuery, type CompiledQuery } from './filters.ts'
import {
  assembleWidgetResult,
  MAX_WIDGET_ROWS,
  type CacheReading,
  type FilterOptionsRequest,
  type FilterOptionsResult,
  type ForgetTarget,
  type WidgetOutcome,
  type WidgetResult,
  type WidgetScope,
} from './widget-result.ts'
import { shapeRows, shapingOf, type Shaping } from './widget-shaping.ts'

export {
  dashboardScope,
  draftScope,
  failedWidget,
  MAX_WIDGET_ROWS,
  widgetBindings,
  type CacheReading,
  type DashboardScope,
  type DraftScope,
  type FilterOptionsRequest,
  type FilterOptionsResult,
  type ForgetTarget,
  type KeyedWidget,
  type RemovedFromDashboard,
  type WidgetDefinition,
  type WidgetKey,
  type WidgetResult,
  type WidgetScope,
} from './widget-result.ts'

export interface WidgetRequest {
  readonly scope: WidgetScope
  readonly widget: WidgetDef
  readonly query: CompiledQuery
  readonly variant: string | null
  readonly revisions: ReadonlyMap<string, number>
  readonly moment: RunMoment
  readonly dependencies?: readonly string[]
}

export interface RunWidgetResult {
  readonly widget: WidgetResult
  readonly reading: CacheReading
}

export type PreparedWidgetOutcome =
  | { readonly kind: 'computed'; readonly widget: WidgetResult; readonly cacheable: boolean }
  | { readonly kind: 'aborted' }

export interface PreparedWidget {
  readonly cacheKey: string
  readonly reading: CacheReading
  cached(): Promise<WidgetResult | null>
  run(signal?: AbortSignal): Promise<PreparedWidgetOutcome>
}

export interface CheckWidgetRequest extends Omit<WidgetRequest, 'variant'> {
  readonly validate: (result: QueryResult) => Promise<string | null> | string | null
}

export type CheckedWidget =
  | { readonly ok: false; readonly error: string }
  | {
      readonly ok: true
      readonly widget: WidgetResult
      readonly commitCache: () => Promise<void>
    }

export type ExploreComputeOutcome<T extends { readonly result: QueryResult }> =
  | { readonly kind: 'ok'; readonly payload: T }
  | { readonly kind: 'refused'; readonly reason: string }

export interface ExploreWidgetRequest<T extends { readonly result: QueryResult }> {
  readonly dashboardId: string
  readonly widget: WidgetDef
  readonly query: CompiledQuery
  readonly revisions: ReadonlyMap<string, number>
  readonly moment: RunMoment
  readonly compute: () => Promise<ExploreComputeOutcome<T>>
  readonly cacheScope?: unknown
  readonly dependencies?: readonly string[]
}

export type ExploreWidgetResult<T extends { readonly result: QueryResult }> =
  | { readonly kind: 'ok'; readonly payload: T; readonly widget: WidgetResult }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'error'; readonly error: string; readonly widget: WidgetResult }

const MAX_FILTER_VARIANTS = 20
const MAX_EXPLORE_VARIANTS = 20

const filterRef = (filterId: string) => `filter:${filterId}`
const exploreScopePrefix = (dashboardId: string) => `explore:${dashboardId}`
const utcHourOnProjectDay = (moment: RunMoment) => `${moment.now.toISOString().slice(0, 13)}/${moment.today}`

function clockBucket(clock: WidgetDef['clock'], moment: RunMoment) {
  if (!clock) return null
  return clock === 'day' ? moment.today : utcHourOnProjectDay(moment)
}

function cacheClock(widget: WidgetDef): WidgetDef['clock'] {
  if (widget.clock === 'hour') return 'hour'
  if (widget.completePeriodsOnly) return 'day'
  return widget.clock
}

type SelectOutcome =
  | {
      readonly kind: 'ok'
      readonly result: QueryResult
      readonly computedAt: string
      readonly durationMs: number
      readonly cacheable: boolean
    }
  | { readonly kind: 'error'; readonly error: string }
  | { readonly kind: 'aborted' }

interface SelectAndCacheOptions {
  readonly ref: string
  readonly key: string
  readonly query: CompiledQuery
  readonly prunePrefix: string | null
  readonly shape: (selected: QueryResult) => QueryResult
  readonly timezone: Timezone
  readonly weekStart?: Weekday
  readonly signal: AbortSignal | undefined
  readonly maxRows?: number
}

interface ResolvedWidgetKey {
  dependencies: string[]
  shaping: Shaping
  bucket: string | null
  key: string
}

function exploreVariant(widget: WidgetDef, query: CompiledQuery, cacheScope?: unknown): string {
  const parts: unknown[] = [
    query.sql,
    query.params,
    query.breakdown,
    query.grainColumn,
    [widget.x, widget.series, widget.y, widget.breakdowns !== undefined],
  ]
  if (cacheScope !== undefined) parts.push(cacheScope)
  return hashKey(parts).slice(0, 16)
}

function scopePrefix(scope: WidgetScope): string {
  switch (scope.kind) {
    case 'dashboard':
      return scope.dashboardId
    case 'draft':
      return `draft:${scope.subject}:${scope.dashboardId}`
  }
}

function widgetCacheKey(
  query: CompiledQuery,
  dependencies: string[],
  revisions: ReadonlyMap<string, number>,
  timezone: Timezone,
  clockReading: string | null,
  shaping: Shaping = {},
  weekStart: Weekday = MONDAY,
): string {
  const deps = dependencies.map((dep) => [dep, revisions.get(dep)])
  const parts: unknown[] = [query.sql]
  if (Object.keys(query.params).length > 0) parts.push(query.params)
  parts.push(deps, clockReading)
  if (shaping.openBucket || shaping.topN) parts.push(shaping)
  if (weekStart !== MONDAY) parts.push(weekStart)
  return hashKeyKeepingUtcKeys(parts, timezone)
}

function tableRevisionsOf(dependencies: readonly string[], revisions: ReadonlyMap<string, number>) {
  return new Map(
    dependencies.flatMap((table) => {
      const revision = revisions.get(table)
      return revision === undefined ? [] : [[table, revision] as const]
    }),
  )
}

function okOutcome(
  result: QueryResult,
  cached: boolean,
  computedAt: string,
  durationMs: number,
): WidgetOutcome {
  return { kind: 'ok', result, cached, computedAt, durationMs }
}

function errorOutcome(error: string): WidgetOutcome {
  return { kind: 'error', error }
}

export class WidgetCache {
  private readonly selects = new AbortableSingleflight<SelectOutcome>({ kind: 'aborted' })

  constructor(
    private readonly db: Warehouse,
    private readonly cache: WidgetCacheStore,
    private readonly localTime: () => LocalTimeDefinition,
  ) {}

  async runWidget(request: WidgetRequest): Promise<RunWidgetResult> {
    const prepared = await this.prepareWidget(request)
    const hit = await prepared.cached()
    if (hit) return { widget: hit, reading: prepared.reading }
    const outcome = await prepared.run()
    if (outcome.kind === 'aborted') throw new Error('Widget run aborted without an AbortSignal')
    return { widget: outcome.widget, reading: prepared.reading }
  }

  async prepareWidget(request: WidgetRequest): Promise<PreparedWidget> {
    const { scope, widget, query, variant, revisions, moment, dependencies: knownDeps } = request
    const { dependencies, shaping, bucket, key } = await this.resolveWidgetKey(
      widget,
      query,
      revisions,
      moment,
      knownDeps,
    )
    const base = `${scopePrefix(scope)}/${widget.id}`
    const ref = variant ? `${base}${VARIANT_MARK}${variant}` : base
    const prunePrefix = variant ? `${base}${VARIANT_MARK}` : null
    const reading: CacheReading = {
      tables: tableRevisionsOf(dependencies, revisions),
      clockBucket: bucket,
      timezone: moment.timezone,
    }
    return {
      cacheKey: key,
      reading,
      cached: async () => {
        const hit = this.cache.cachedWidget(ref, key)
        if (!hit) return null
        return assembleWidgetResult(
          widget,
          query,
          dependencies,
          okOutcome(hit.result, true, hit.computedAt, hit.durationMs),
        )
      },
      run: async (signal?: AbortSignal): Promise<PreparedWidgetOutcome> => {
        if (signal?.aborted) return { kind: 'aborted' }
        const outcome = await this.selectAndCache({
          ref,
          key,
          query,
          prunePrefix,
          shape: (selected) => shapeRows(selected, shaping, moment.today),
          timezone: moment.timezone,
          weekStart: moment.weekStart,
          signal,
        })
        switch (outcome.kind) {
          case 'aborted':
            return { kind: 'aborted' }
          case 'ok':
            return {
              kind: 'computed',
              widget: assembleWidgetResult(widget, query, dependencies, { ...outcome, cached: false }),
              cacheable: outcome.cacheable,
            }
          case 'error':
            return {
              kind: 'computed',
              widget: assembleWidgetResult(widget, query, dependencies, outcome),
              cacheable: false,
            }
        }
      },
    }
  }

  async checkWidget(request: CheckWidgetRequest): Promise<CheckedWidget> {
    try {
      const { scope, widget, query, revisions, moment, validate, dependencies: knownDeps } = request
      const resolved = await this.resolveWidgetKey(widget, query, revisions, moment, knownDeps)
      const ref = `${scopePrefix(scope)}/${widget.id}`
      const hit = resolved.shaping.openBucket ? null : this.cache.cachedWidget(ref, resolved.key)
      if (!hit) return await this.selectAndCheck(request, resolved, ref)
      const problem = await validate(hit.result)
      if (problem !== null) return { ok: false, error: problem }
      const outcome = okOutcome(hit.result, true, hit.computedAt, hit.durationMs)
      return {
        ok: true,
        widget: assembleWidgetResult(widget, query, resolved.dependencies, outcome),
        commitCache: async () => {},
      }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  private async selectAndCheck(
    request: CheckWidgetRequest,
    resolved: ResolvedWidgetKey,
    ref: string,
  ): Promise<CheckedWidget> {
    const { widget, query, moment, validate } = request
    const { dependencies, shaping, key } = resolved
    const started = performance.now()
    const definedAtSelect = this.localTime()
    const { truncated: _, ...selected } = await selectCompiled(this.db, query, MAX_WIDGET_ROWS)
    const durationMs = Math.round(performance.now() - started)
    const canCache = this.isLocalTimeStable(definedAtSelect, moment.timezone, moment.weekStart)
    const problem = await validate(selected)
    if (problem !== null) return { ok: false, error: problem }
    const result = shapeRows(selected, shaping, moment.today)
    const computedAt = new Date().toISOString()
    let committed = false
    const commitCache = async () => {
      if (
        committed ||
        !canCache ||
        !this.isLocalTimeStable(definedAtSelect, moment.timezone, moment.weekStart)
      ) {
        return
      }
      committed = true
      if (this.cache.hasCachedWidget(ref, key)) return
      if (!this.isLocalTimeStable(definedAtSelect, moment.timezone, moment.weekStart)) return
      this.cache.saveWidget({ ref, key, result, computedAt, durationMs })
    }
    const outcome = okOutcome(result, false, computedAt, durationMs)
    return { ok: true, widget: assembleWidgetResult(widget, query, dependencies, outcome), commitCache }
  }

  async exploreWidget<T extends { readonly result: QueryResult }>(
    request: ExploreWidgetRequest<T>,
  ): Promise<ExploreWidgetResult<T>> {
    const {
      dashboardId,
      widget,
      query,
      revisions,
      moment,
      compute,
      cacheScope,
      dependencies: knownDeps,
    } = request
    const resolved = await this.resolveWidgetKey(widget, query, revisions, moment, knownDeps)
    const { dependencies, shaping } = resolved
    const key =
      cacheScope === undefined
        ? resolved.key
        : hashKeyKeepingUtcKeys([resolved.key, cacheScope], moment.timezone)
    const prefix = `${exploreScopePrefix(dashboardId)}/${widget.id}${VARIANT_MARK}`
    const ref = `${prefix}${exploreVariant(widget, query, cacheScope)}`
    const hit = this.cache.cachedJson(ref, key)
    if (hit) {
      const payload = hit.result as T
      const outcome = okOutcome(payload.result, true, hit.computedAt, hit.durationMs)
      return { kind: 'ok', payload, widget: assembleWidgetResult(widget, query, dependencies, outcome) }
    }
    const started = performance.now()
    const definedAtSelect = this.localTime()
    try {
      const computed = await compute()
      if (computed.kind === 'refused') return { kind: 'refused', reason: computed.reason }
      const payload: T = {
        ...computed.payload,
        result: shapeRows(computed.payload.result, shaping, moment.today),
      }
      const durationMs = Math.round(performance.now() - started)
      const computedAt = new Date().toISOString()
      if (this.isLocalTimeStable(definedAtSelect, moment.timezone, moment.weekStart)) {
        this.cache.saveJson({ ref, key, result: payload, computedAt, durationMs })
        this.cache.pruneWidgets(prefix, MAX_EXPLORE_VARIANTS)
      }
      const outcome = okOutcome(payload.result, false, computedAt, durationMs)
      return { kind: 'ok', payload, widget: assembleWidgetResult(widget, query, dependencies, outcome) }
    } catch (error) {
      const message = errorMessage(error)
      return {
        kind: 'error',
        error: message,
        widget: assembleWidgetResult(widget, query, dependencies, errorOutcome(message)),
      }
    }
  }

  async filterOptions(request: FilterOptionsRequest): Promise<FilterOptionsResult> {
    const { ref, prunePrefix, key, query } = await this.resolveFilterOptions(request)
    const hit = this.cache.cachedWidget(ref, key)
    if (hit) {
      return {
        ok: true,
        result: hit.result,
        cached: true,
        computedAt: hit.computedAt,
        durationMs: hit.durationMs,
      }
    }
    const outcome = await this.selectAndCache({
      ref,
      key,
      query,
      prunePrefix,
      shape: (selected) => selected,
      timezone: request.timezone,
      signal: undefined,
      maxRows: request.maxRows,
    })
    if (outcome.kind === 'ok') {
      return {
        ok: true,
        result: outcome.result,
        cached: false,
        computedAt: outcome.computedAt,
        durationMs: outcome.durationMs,
      }
    }
    return {
      ok: false,
      error: outcome.kind === 'error' ? outcome.error : 'Filter options query aborted',
    }
  }

  async cachedFilterOptions(request: FilterOptionsRequest): Promise<QueryResult | null> {
    const { ref, key } = await this.resolveFilterOptions(request)
    const hit = this.cache.cachedWidget(ref, key)
    return hit ? hit.result : null
  }

  async forget(target: ForgetTarget): Promise<void> {
    switch (target.kind) {
      case 'dashboard': {
        this.cache.pruneWidgets(`${target.dashboardId}/`, 0)
        this.cache.pruneWidgets(`${exploreScopePrefix(target.dashboardId)}/`, 0)
        return
      }
      case 'removed': {
        const savedRefs = [...target.removed.widgetIds, ...target.removed.filterIds.map(filterRef)].map(
          (ref) => `${target.dashboardId}/${ref}`,
        )
        const exploreRefs = target.removed.widgetIds.map(
          (id) => `${exploreScopePrefix(target.dashboardId)}/${id}`,
        )
        this.cache.forgetWidgets([...savedRefs, ...exploreRefs])
        return
      }
      case 'draft': {
        this.cache.pruneWidgets(`${scopePrefix(target)}/`, 0)
        return
      }
    }
  }

  private resolveDependencies(
    sql: string,
    revisions: ReadonlyMap<string, number>,
    provided: readonly string[] | undefined,
  ): Promise<string[]> {
    if (provided !== undefined) {
      return Promise.resolve([...new Set(provided.filter((table) => revisions.has(table)))].sort())
    }
    return astTableDependenciesForRevisions(this.db, sql, revisions)
  }

  private async resolveWidgetKey(
    widget: WidgetDef,
    query: CompiledQuery,
    revisions: ReadonlyMap<string, number>,
    moment: RunMoment,
    providedDependencies?: readonly string[],
  ): Promise<ResolvedWidgetKey> {
    const dependencies = await this.resolveDependencies(query.sql, revisions, providedDependencies)
    const shaping = shapingOf(widget, query)
    const bucket = clockBucket(cacheClock(widget), moment)
    const key = widgetCacheKey(
      query,
      dependencies,
      revisions,
      moment.timezone,
      bucket,
      shaping,
      moment.weekStart,
    )
    return { dependencies, shaping, bucket, key }
  }

  private async resolveFilterOptions(request: FilterOptionsRequest) {
    const dependencies = await this.resolveDependencies(request.sql, request.revisions, request.dependencies)
    const query: CompiledQuery = request.params
      ? { ...emptyQuery(request.sql), params: request.params }
      : emptyQuery(request.sql)
    const base = `${request.dashboardId}/${filterRef(request.filterId)}`
    const ref = request.variant ? `${base}${VARIANT_MARK}${request.variant}` : base
    const prunePrefix = request.variant ? `${base}${VARIANT_MARK}` : null
    const key = widgetCacheKey(
      query,
      dependencies,
      request.revisions,
      request.timezone,
      request.today ?? null,
    )
    return { ref, prunePrefix, key, query }
  }

  private isLocalTimeStable(
    definedAtSelect: LocalTimeDefinition,
    timezone: Timezone,
    weekStart?: Weekday,
  ): boolean {
    return (
      definedAtSelect.kind === 'defined' &&
      definedAtSelect.timezone === timezone &&
      (weekStart === undefined || weekdayOfWeekStart(definedAtSelect.weekStart) === weekStart) &&
      this.localTime() === definedAtSelect
    )
  }

  private selectAndCache(options: SelectAndCacheOptions): Promise<SelectOutcome> {
    const { ref, key, signal, maxRows = MAX_WIDGET_ROWS } = options
    return this.selects.run(`${ref}\0${key}\0${maxRows}`, signal, (sharedSignal) =>
      this.executeSelectAndCache(options, sharedSignal),
    )
  }

  private async executeSelectAndCache(
    options: SelectAndCacheOptions,
    signal: AbortSignal,
  ): Promise<SelectOutcome> {
    const { ref, key, query, prunePrefix, shape, timezone, weekStart, maxRows = MAX_WIDGET_ROWS } = options
    const started = performance.now()
    const definedAtSelect = this.localTime()
    try {
      const { truncated: _, ...selected } = await selectCompiled(this.db, query, maxRows, signal)
      if (signal.aborted) return { kind: 'aborted' }
      const result = shape(selected)
      const durationMs = Math.round(performance.now() - started)
      const computedAt = new Date().toISOString()
      const cacheable = this.isLocalTimeStable(definedAtSelect, timezone, weekStart)
      if (cacheable) {
        this.cache.saveWidget({ ref, key, result, computedAt, durationMs })
        if (prunePrefix) this.cache.pruneWidgets(prunePrefix, MAX_FILTER_VARIANTS)
      }
      return { kind: 'ok', result, computedAt, durationMs, cacheable }
    } catch (error) {
      if (signal.aborted) return { kind: 'aborted' }
      return { kind: 'error', error: errorMessage(error) }
    }
  }
}
