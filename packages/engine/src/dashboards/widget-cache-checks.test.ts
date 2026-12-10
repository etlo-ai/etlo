import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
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
  type CheckWidgetRequest,
  type CheckedWidget,
  type ExploreComputeOutcome,
  type ExploreWidgetRequest,
  type ExploreWidgetResult,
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

interface ExplorePayload {
  readonly result: QueryResult
  readonly sql: string
  readonly otherGrouped: boolean
}

describe('WidgetCache.checkWidget', () => {
  test('validates unshaped rows, measures query duration before validation, and defers an idempotent commitCache', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let fakeNow = 100
    const originalNow = performance.now.bind(performance)
    performance.now = () => fakeNow
    try {
      const saveWidgetSpy = spyOn(widgetCache, 'saveWidget')
      onCleanup(() => saveWidgetSpy.mockRestore())
      const trackedDb: Warehouse = Object.assign(Object.create(db), {
        select: async (...args: Parameters<Warehouse['select']>) => {
          const result = await db.select(...args)
          fakeNow += 15
          return result
        },
      })
      const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
      const sql = "select * from (values ('a', 40), ('b', 30), ('c', 20), ('d', 10)) as t(label, total)"
      const widget = widgetDef({ id: 'top_bars', type: 'bar', x: 'label', y: 'total', limit: 2, sql })
      const query = emptyQuery(sql)
      const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
      const seenRowCounts: number[] = []

      const request: CheckWidgetRequest = {
        scope: dashboardScope('sales'),
        widget,
        query,
        revisions: new Map(),
        moment,
        validate: (selected) => {
          seenRowCounts.push(selected.rows.length)
          fakeNow += 800
          return null
        },
      }
      const checked: CheckedWidget = await cache.checkWidget(request)
      expect(checked.ok).toBe(true)
      if (!checked.ok) throw new Error('expected ok')
      expect(seenRowCounts).toEqual([4])
      expect(checked.widget.cached).toBe(false)
      expect(checked.widget.durationMs).toBe(15)
      expect(checked.widget.result?.rows).toEqual([
        { label: 'a', total: 40 },
        { label: 'b', total: 30 },
        { label: 'Other', total: 30 },
      ])

      const preparedBeforeCommit = await cache.prepareWidget({
        scope: dashboardScope('sales'),
        widget,
        query,
        variant: null,
        revisions: new Map(),
        moment,
      })
      expect(await preparedBeforeCommit.cached()).toBeNull()
      expect(saveWidgetSpy).toHaveBeenCalledTimes(0)

      await checked.commitCache()
      expect(saveWidgetSpy).toHaveBeenCalledTimes(1)
      expect((await preparedBeforeCommit.cached())?.result?.rows).toEqual([
        { label: 'a', total: 40 },
        { label: 'b', total: 30 },
        { label: 'Other', total: 30 },
      ])

      await checked.commitCache()
      expect(saveWidgetSpy).toHaveBeenCalledTimes(1)
    } finally {
      performance.now = originalNow
    }
  })

  test('skips cache lookup when open-bucket shaping applies and passes unshaped rows to validate', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const sql = "select * from (values ('2026-09-01', 10), ('2026-10-01', 20)) as t(month, total)"
    const widget = widgetDef({
      id: 'closed_months',
      type: 'bar',
      x: 'month',
      y: 'total',
      completePeriodsOnly: true,
      sql,
    })
    const query = { ...emptyQuery(sql), grain: 'month' as const, grainColumn: 'month' }
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)

    const warmed = await cache.runWidget({
      scope: dashboardScope('sales'),
      widget,
      query,
      variant: null,
      revisions: new Map(),
      moment,
    })
    expect(warmed.widget.result?.rows).toEqual([{ month: '2026-09-01', total: 10 }])
    expect(selects).toBe(1)

    let validatedMonths: unknown[] = []
    const checked = await cache.checkWidget({
      scope: dashboardScope('sales'),
      widget,
      query,
      revisions: new Map(),
      moment,
      validate: (selected) => {
        validatedMonths = selected.rows.map((row) => row.month)
        return null
      },
    })
    expect(checked.ok).toBe(true)
    if (!checked.ok) throw new Error('expected ok')
    expect(selects).toBe(2)
    expect(validatedMonths).toEqual(['2026-09-01', '2026-10-01'])
    expect(checked.widget.cached).toBe(false)
    expect(checked.widget.result?.rows).toEqual([{ month: '2026-09-01', total: 10 }])
  })

  test('reuses cache on non-open-bucket hits, still validates, and refuses caching when validation fails', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const sql = 'select 5 as value'
    const widget = widgetDef({ id: 'kpi_w', sql })
    const query = emptyQuery(sql)
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)

    const failed = await cache.checkWidget({
      scope: dashboardScope('sales'),
      widget,
      query,
      revisions: new Map(),
      moment,
      validate: () => 'invalid chart',
    })
    expect(failed).toEqual({ ok: false, error: 'invalid chart' })
    expect(selects).toBe(1)

    const prepared = await cache.prepareWidget({
      scope: dashboardScope('sales'),
      widget,
      query,
      variant: null,
      revisions: new Map(),
      moment,
    })
    expect(await prepared.cached()).toBeNull()

    await cache.runWidget({
      scope: dashboardScope('sales'),
      widget,
      query,
      variant: null,
      revisions: new Map(),
      moment,
    })
    expect(selects).toBe(2)

    let validatedCached = false
    const hitCheck = await cache.checkWidget({
      scope: dashboardScope('sales'),
      widget,
      query,
      revisions: new Map(),
      moment,
      validate: () => {
        validatedCached = true
        return null
      },
    })
    expect(hitCheck.ok).toBe(true)
    if (!hitCheck.ok) throw new Error('expected ok')
    expect(validatedCached).toBe(true)
    expect(hitCheck.widget.cached).toBe(true)
    expect(selects).toBe(2)
    await hitCheck.commitCache()
  })

  test('reads and writes cache entries under a draft scope without colliding with saved dashboard or other drafts', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const sql = 'select 42 as value'
    const widget = widgetDef({ id: 'kpi_draft', sql })
    const query = emptyQuery(sql)
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
    const revisions = new Map<string, number>()

    const aliceScope = draftScope('alice', 'sales')
    const bobScope = draftScope('bob', 'sales')
    const savedScope = dashboardScope('sales')

    const checked = await cache.checkWidget({
      scope: aliceScope,
      widget,
      query,
      revisions,
      moment,
      validate: () => null,
    })
    expect(checked.ok).toBe(true)
    if (!checked.ok) throw new Error('expected ok')
    expect(checked.widget.cached).toBe(false)
    expect(selects).toBe(1)

    await checked.commitCache()

    const aliceHit = await cache.checkWidget({
      scope: aliceScope,
      widget,
      query,
      revisions,
      moment,
      validate: () => null,
    })
    expect(aliceHit.ok).toBe(true)
    if (!aliceHit.ok) throw new Error('expected ok')
    expect(aliceHit.widget.cached).toBe(true)
    expect(selects).toBe(1)

    const alicePrepared = await cache.prepareWidget({
      scope: aliceScope,
      widget,
      query,
      variant: null,
      revisions,
      moment,
    })
    expect((await alicePrepared.cached())?.result?.rows).toEqual([{ value: 42 }])

    const savedPrepared = await cache.prepareWidget({
      scope: savedScope,
      widget,
      query,
      variant: null,
      revisions,
      moment,
    })
    expect(await savedPrepared.cached()).toBeNull()

    const bobPrepared = await cache.prepareWidget({
      scope: bobScope,
      widget,
      query,
      variant: null,
      revisions,
      moment,
    })
    expect(await bobPrepared.cached()).toBeNull()

    await cache.forget({ kind: 'draft', subject: 'alice', dashboardId: 'sales' })
    expect(await alicePrepared.cached()).toBeNull()
  })
})

describe('WidgetCache.exploreWidget', () => {
  test('shapes compute output before persisting, isolates from saved dashboard cache, and returns errors cleanly', async () => {
    const { db, cache } = await openCacheHarness()
    const sql = "select * from (values ('a', 50), ('b', 30), ('c', 20), ('d', 10)) as t(label, total)"
    const widget = widgetDef({ id: 'rev', type: 'bar', x: 'label', y: 'total', limit: 2, sql })
    const query = emptyQuery(sql)
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
    let computeCalls = 0

    const request: ExploreWidgetRequest<ExplorePayload> = {
      dashboardId: 'sales',
      widget,
      query,
      revisions: new Map(),
      moment,
      compute: async (): Promise<ExploreComputeOutcome<ExplorePayload>> => {
        computeCalls++
        const { truncated: _, ...selected } = await db.select(sql, 100)
        return { kind: 'ok', payload: { result: selected, sql, otherGrouped: true } }
      },
    }

    const first: ExploreWidgetResult<ExplorePayload> = await cache.exploreWidget(request)
    expect(first.kind).toBe('ok')
    if (first.kind !== 'ok') throw new Error('expected ok')
    expect(computeCalls).toBe(1)
    expect(first.widget.cached).toBe(false)
    expect(first.payload.otherGrouped).toBe(true)
    expect(first.payload.result.rows).toEqual([
      { label: 'a', total: 50 },
      { label: 'b', total: 30 },
      { label: 'Other', total: 30 },
    ])
    expect(first.widget.result).toEqual(first.payload.result)

    const second = await cache.exploreWidget(request)
    expect(second.kind).toBe('ok')
    if (second.kind !== 'ok') throw new Error('expected ok')
    expect(computeCalls).toBe(1)
    expect(second.widget.cached).toBe(true)
    expect(second.payload.result.rows).toEqual(first.payload.result.rows)

    const savedPrepared = await cache.prepareWidget({
      scope: dashboardScope('sales'),
      widget,
      query,
      variant: null,
      revisions: new Map(),
      moment,
    })
    expect(await savedPrepared.cached()).toBeNull()

    const failed = await cache.exploreWidget({
      ...request,
      query: emptyQuery('select 99 as total'),
      compute: () => Promise.reject(new Error('explore boom')),
    })
    expect(failed.kind).toBe('error')
    if (failed.kind !== 'error') throw new Error('expected error')
    expect(failed.error).toBe('explore boom')
    expect(failed.widget.result).toBeNull()
    expect(failed.widget.error).toBe('explore boom')
  })

  test('returns refused compute outcomes without shaping or persisting to cache', async () => {
    const { db, widgetCache, projectClock } = await openCacheHarness()
    const saveJsonSpy = spyOn(widgetCache, 'saveJson')
    onCleanup(() => saveJsonSpy.mockRestore())
    const cache = new WidgetCache(db, widgetCache, () => projectClock.localTime)
    const sql = "select * from (values ('a', 50), ('b', 30)) as t(label, total)"
    const widget = widgetDef({ id: 'refused_w', type: 'bar', x: 'label', y: 'total', limit: 1, sql })
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
    let computeCalls = 0

    const request: ExploreWidgetRequest<ExplorePayload> = {
      dashboardId: 'sales',
      widget,
      query: emptyQuery(sql),
      revisions: new Map(),
      moment,
      compute: async () => {
        computeCalls++
        return { kind: 'refused', reason: 'Comparison is only available on single-series charts' }
      },
    }

    const first = await cache.exploreWidget(request)
    expect(first).toEqual({
      kind: 'refused',
      reason: 'Comparison is only available on single-series charts',
    })
    expect(computeCalls).toBe(1)
    expect(saveJsonSpy).toHaveBeenCalledTimes(0)

    const second = await cache.exploreWidget(request)
    expect(second).toEqual({
      kind: 'refused',
      reason: 'Comparison is only available on single-series charts',
    })
    expect(computeCalls).toBe(2)
    expect(saveJsonSpy).toHaveBeenCalledTimes(0)
  })

  test('prunes explore variants beyond the cap of 20', async () => {
    const { db, cache } = await openCacheHarness()
    const widget = widgetDef({ id: 'cuts', type: 'table', sql: 'select 0 as n' })
    const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
    const baseTime = new Date('2026-10-23T12:00:00Z').getTime()
    let computeCalls = 0

    const runVariant = (index: number) => {
      const sql = `select ${index} as n`
      return cache.exploreWidget<ExplorePayload>({
        dashboardId: 'sales',
        widget,
        query: emptyQuery(sql),
        revisions: new Map(),
        moment,
        compute: async () => {
          computeCalls++
          const { truncated: _, ...selected } = await db.select(sql, 10)
          return { kind: 'ok', payload: { result: selected, sql, otherGrouped: false } }
        },
      })
    }

    try {
      for (let i = 0; i < 22; i++) {
        setSystemTime(new Date(baseTime + i * 1_000))
        const outcome = await runVariant(i)
        expect(outcome.kind).toBe('ok')
      }
      expect(computeCalls).toBe(22)

      const recent = await runVariant(21)
      expect(recent.kind).toBe('ok')
      if (recent.kind !== 'ok') throw new Error('expected ok')
      expect(recent.widget.cached).toBe(true)
      expect(computeCalls).toBe(22)

      setSystemTime(new Date(baseTime + 30_000))
      const evicted = await runVariant(0)
      expect(evicted.kind).toBe('ok')
      if (evicted.kind !== 'ok') throw new Error('expected ok')
      expect(evicted.widget.cached).toBe(false)
      expect(computeCalls).toBe(23)
    } finally {
      setSystemTime()
    }
  })
})
