import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { UTC } from '@etlo/calendar'
import type { Warehouse } from '../db/warehouse.ts'
import { runMomentAt, systemClock } from '../shared/clock.ts'
import type { QueryResult, WidgetDef } from '../shared/types.ts'
import { cleanup, duckdbOf, metaOf, onCleanup, openTestEngine, workspaceOf } from '../testing/harness.ts'
import { ProjectClock } from '../workspace/project-clock.ts'
import { emptyQuery } from './filters.ts'
import {
  dashboardScope,
  draftScope,
  WidgetCache,
  type CacheReading,
  type DashboardScope,
  type DraftScope,
  type FilterOptionsRequest,
  type FilterOptionsResult,
  type ForgetTarget,
  type PreparedWidget,
  type PreparedWidgetOutcome,
  type RunWidgetResult,
  type WidgetRequest,
  type WidgetScope,
} from './widgets.ts'

afterEach(cleanup)

function widgetDef(overrides: Partial<WidgetDef> = {}): WidgetDef {
  return {
    id: 'w1',
    title: 'W1',
    type: 'table',
    sql: 'select 1 as value',
    ...overrides,
  }
}

async function openCacheHarness() {
  const engine = await openTestEngine()
  const db = duckdbOf(engine)
  const { widgetCache } = metaOf(engine)
  const projectClock = new ProjectClock({
    workspace: workspaceOf(engine),
    warehouse: db,
    clock: systemClock,
  })
  await projectClock.load()
  const cache = new WidgetCache(db, widgetCache, () => projectClock.localTime)
  return { db, widgetCache, projectClock, cache }
}

describe('WidgetCache.runWidget and typed scopes', () => {
  test('executes once, caches subsequent reads, and isolates dashboard and draft scopes', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
    const revisions = new Map<string, number>()

    const requestFor = (scope: WidgetScope, sql: string): WidgetRequest => ({
      scope,
      widget: widgetDef({ sql }),
      query: emptyQuery(sql),
      variant: null,
      revisions,
      moment,
    })

    const saved: DashboardScope = dashboardScope('sales')
    const aliceDraft: DraftScope = draftScope('alice', 'sales')
    const bobDraft: DraftScope = draftScope('bob', 'sales')

    const first: RunWidgetResult = await cache.runWidget(requestFor(saved, 'select 10 as value'))
    expect(first.widget.cached).toBe(false)
    expect(first.widget.result?.rows).toEqual([{ value: 10 }])
    expect(first.reading.timezone).toBe(UTC)
    expect(selects).toBe(1)

    const second = await cache.runWidget(requestFor(saved, 'select 10 as value'))
    expect(second.widget.cached).toBe(true)
    expect(second.widget.result?.rows).toEqual([{ value: 10 }])
    expect(selects).toBe(1)

    const alice = await cache.runWidget(requestFor(aliceDraft, 'select 20 as value'))
    expect(alice.widget.cached).toBe(false)
    expect(alice.widget.result?.rows).toEqual([{ value: 20 }])
    expect(selects).toBe(2)

    const bob = await cache.runWidget(requestFor(bobDraft, 'select 30 as value'))
    expect(bob.widget.cached).toBe(false)
    expect(bob.widget.result?.rows).toEqual([{ value: 30 }])
    expect(selects).toBe(3)

    const savedStillCached = await cache.runWidget(requestFor(saved, 'select 10 as value'))
    expect(savedStillCached.widget.cached).toBe(true)
    expect(savedStillCached.widget.result?.rows).toEqual([{ value: 10 }])
    expect(selects).toBe(3)
  })

  test('hits legacy UTC cache entries seeded under the pre-upgrade SHA-1 key without running DuckDB', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const sql = 'select 1 as value'
    const legacyUtcKey = new Bun.CryptoHasher('sha1').update(JSON.stringify([sql, [], null])).digest('hex')
    widgetCache.saveWidget({
      ref: 'legacy_dash/w1',
      key: legacyUtcKey,
      result: {
        columns: [{ name: 'value', type: 'INTEGER', kind: 'number' }],
        rows: [{ value: 999 }],
      },
      computedAt: '2026-10-01T00:00:00.000Z',
      durationMs: 4,
    })

    const outcome = await cache.runWidget({
      scope: dashboardScope('legacy_dash'),
      widget: widgetDef({ sql }),
      query: emptyQuery(sql),
      variant: null,
      revisions: new Map(),
      moment: runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC),
    })

    expect(outcome.widget.cached).toBe(true)
    expect(outcome.widget.result?.rows).toEqual([{ value: 999 }])
    expect(selects).toBe(0)
  })
})

describe('WidgetCache.prepareWidget', () => {
  test('resolves AST dependencies and cacheKey without reading SQLite, and hits CTE-shadowed queries with zero db.select calls', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cachedWidgetSpy = spyOn(widgetCache, 'cachedWidget')
    onCleanup(() => cachedWidgetSpy.mockRestore())
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const sql = 'with models as (select 42 as deals) select models.deals from models'
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)

    const initial: PreparedWidget = await cache.prepareWidget({
      scope: dashboardScope('cte_dash'),
      widget: widgetDef({ sql }),
      query: emptyQuery(sql),
      variant: null,
      revisions: new Map([['models.deals', 1]]),
      moment,
    })
    expect(cachedWidgetSpy).toHaveBeenCalledTimes(0)
    expect(selects).toBe(0)
    const reading: CacheReading = initial.reading
    expect(reading.tables.size).toBe(0)
    expect(initial.cacheKey).toBeString()

    expect(await initial.cached()).toBeNull()
    expect(cachedWidgetSpy).toHaveBeenCalledTimes(1)
    expect(selects).toBe(0)

    const computed: PreparedWidgetOutcome = await initial.run()
    expect(computed.kind).toBe('computed')
    if (computed.kind !== 'computed') throw new Error('expected computed')
    expect(computed.widget.cached).toBe(false)
    expect(computed.widget.dependencies).toEqual([])
    expect(computed.widget.result?.rows).toEqual([{ deals: 42 }])
    expect(selects).toBe(1)

    const afterUnrelatedModelBump = await cache.prepareWidget({
      scope: dashboardScope('cte_dash'),
      widget: widgetDef({ sql }),
      query: emptyQuery(sql),
      variant: null,
      revisions: new Map([['models.deals', 99]]),
      moment,
    })
    expect(cachedWidgetSpy).toHaveBeenCalledTimes(1)
    expect(afterUnrelatedModelBump.cacheKey).toBe(initial.cacheKey)

    const hit = await afterUnrelatedModelBump.cached()
    expect(hit).not.toBeNull()
    expect(hit!.cached).toBe(true)
    expect(hit!.dependencies).toEqual([])
    expect(hit!.result?.rows).toEqual([{ deals: 42 }])
    expect(selects).toBe(1)
  })

  test('returns aborted without running or caching when aborted before or during execution', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    let abortOnSelect: AbortController | null = null
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: async (...args: Parameters<Warehouse['select']>) => {
        selects++
        const result = await db.select(...args)
        abortOnSelect?.abort()
        return result
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const sql = 'select 7 as value'
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
    const request: WidgetRequest = {
      scope: dashboardScope('abort_dash'),
      widget: widgetDef({ sql }),
      query: emptyQuery(sql),
      variant: null,
      revisions: new Map(),
      moment,
    }

    const prepared = await cache.prepareWidget(request)
    const preAborted = new AbortController()
    preAborted.abort()
    expect(await prepared.run(preAborted.signal)).toEqual({ kind: 'aborted' })
    expect(selects).toBe(0)
    expect(await prepared.cached()).toBeNull()

    const midFlight = new AbortController()
    abortOnSelect = midFlight
    expect(await prepared.run(midFlight.signal)).toEqual({ kind: 'aborted' })
    expect(selects).toBe(1)
    expect(await prepared.cached()).toBeNull()
  })
})

describe('WidgetCache.filterOptions and cachedFilterOptions', () => {
  test('caches filter options, hits CTE-shadowed queries via cachedFilterOptions with zero db.select calls, and returns errors cleanly', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const sql = "with models as (select 'open' as deals) select models.deals as stage from models"
    const request: FilterOptionsRequest = {
      dashboardId: 'sales',
      filterId: 'stage',
      sql,
      revisions: new Map([['models.deals', 1]]),
      timezone: UTC,
    }

    expect(await cache.cachedFilterOptions(request)).toBeNull()
    expect(selects).toBe(0)

    const computed: FilterOptionsResult = await cache.filterOptions(request)
    expect(computed.ok).toBe(true)
    if (!computed.ok) throw new Error('expected ok')
    expect(computed.cached).toBe(false)
    expect(computed.result.rows).toEqual([{ stage: 'open' }])
    expect(selects).toBe(1)

    const cachedHit = await cache.cachedFilterOptions({
      ...request,
      revisions: new Map([['models.deals', 5]]),
    })
    expect(cachedHit?.rows).toEqual([{ stage: 'open' }])
    expect(selects).toBe(1)

    const second = await cache.filterOptions(request)
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error('expected ok')
    expect(second.cached).toBe(true)
    expect(selects).toBe(1)

    const failed = await cache.filterOptions({
      ...request,
      filterId: 'broken',
      sql: 'select missing_column from missing_table',
    })
    expect(failed.ok).toBe(false)
    if (failed.ok) throw new Error('expected error')
    expect(failed.error).toContain('missing_table')
    expect(
      await cache.cachedFilterOptions({
        ...request,
        filterId: 'broken',
        sql: 'select missing_column from missing_table',
      }),
    ).toBeNull()
  })
})

describe('WidgetCache.forget', () => {
  test('forgets dashboard + explore while sparing drafts and other dashboards, handles removed widgets/filters, and isolates draft forgets', async () => {
    const { db, cache } = await openCacheHarness()
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
    const revisions = new Map<string, number>()
    const wKeep = widgetDef({ id: 'keep', sql: 'select 1 as v' })
    const wDrop = widgetDef({ id: 'drop', sql: 'select 2 as v' })

    const runSaved = (dashboardId: string, widget: WidgetDef, variant: string | null = null) =>
      cache.runWidget({
        scope: dashboardScope(dashboardId),
        widget,
        query: emptyQuery(widget.sql!),
        variant,
        revisions,
        moment,
      })
    const runDraft = (subject: string, dashboardId: string, widget: WidgetDef) =>
      cache.runWidget({
        scope: draftScope(subject, dashboardId),
        widget,
        query: emptyQuery(widget.sql!),
        variant: null,
        revisions,
        moment,
      })
    const runExplore = (dashboardId: string, widget: WidgetDef) =>
      cache.exploreWidget<{ result: QueryResult }>({
        dashboardId,
        widget,
        query: emptyQuery(widget.sql!),
        revisions,
        moment,
        compute: async () => {
          const { truncated: _, ...selected } = await db.select(widget.sql!, 10)
          return { kind: 'ok', payload: { result: selected } }
        },
      })
    const runFilter = (dashboardId: string, filterId: string) =>
      cache.filterOptions({ dashboardId, filterId, sql: "select 'a' as v", revisions, timezone: UTC })

    await runSaved('sales', wKeep)
    await runSaved('sales', wDrop)
    await runSaved('sales', wDrop, 'v1')
    await runExplore('sales', wKeep)
    await runExplore('sales', wDrop)
    await runFilter('sales', 'f_keep')
    await runFilter('sales', 'f_drop')
    await runDraft('alice', 'sales', wDrop)
    await runDraft('bob', 'sales', wDrop)
    await runSaved('other', wKeep)

    const removeTarget: ForgetTarget = {
      kind: 'removed',
      dashboardId: 'sales',
      removed: { widgetIds: ['drop'], filterIds: ['f_drop'] },
    }
    await cache.forget(removeTarget)

    expect((await runSaved('sales', wDrop)).widget.cached).toBe(false)
    expect((await runSaved('sales', wDrop, 'v1')).widget.cached).toBe(false)
    const droppedExplore = await runExplore('sales', wDrop)
    expect(droppedExplore.kind === 'ok' && droppedExplore.widget.cached).toBe(false)
    expect(
      await cache.cachedFilterOptions({
        dashboardId: 'sales',
        filterId: 'f_drop',
        sql: "select 'a' as v",
        revisions,
        timezone: UTC,
      }),
    ).toBeNull()

    expect((await runSaved('sales', wKeep)).widget.cached).toBe(true)
    const keptExplore = await runExplore('sales', wKeep)
    expect(keptExplore.kind === 'ok' && keptExplore.widget.cached).toBe(true)
    expect(
      await cache.cachedFilterOptions({
        dashboardId: 'sales',
        filterId: 'f_keep',
        sql: "select 'a' as v",
        revisions,
        timezone: UTC,
      }),
    ).not.toBeNull()
    expect((await runDraft('alice', 'sales', wDrop)).widget.cached).toBe(true)

    const draftTarget: ForgetTarget = { kind: 'draft', subject: 'alice', dashboardId: 'sales' }
    await cache.forget(draftTarget)
    expect((await runDraft('alice', 'sales', wDrop)).widget.cached).toBe(false)
    expect((await runDraft('bob', 'sales', wDrop)).widget.cached).toBe(true)
    expect((await runSaved('sales', wKeep)).widget.cached).toBe(true)
    const afterDraftForget = await runExplore('sales', wKeep)
    expect(afterDraftForget.kind === 'ok' && afterDraftForget.widget.cached).toBe(true)

    const dashboardTarget: ForgetTarget = { kind: 'dashboard', dashboardId: 'sales' }
    await cache.forget(dashboardTarget)
    expect((await runSaved('sales', wKeep)).widget.cached).toBe(false)
    const afterDashboardForget = await runExplore('sales', wKeep)
    expect(afterDashboardForget.kind === 'ok' && afterDashboardForget.widget.cached).toBe(false)
    expect(
      await cache.cachedFilterOptions({
        dashboardId: 'sales',
        filterId: 'f_keep',
        sql: "select 'a' as v",
        revisions,
        timezone: UTC,
      }),
    ).toBeNull()
    expect((await runDraft('bob', 'sales', wDrop)).widget.cached).toBe(true)
    expect((await runSaved('other', wKeep)).widget.cached).toBe(true)
  })
})
