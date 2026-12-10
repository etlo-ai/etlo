import { afterEach, describe, expect, test } from 'bun:test'
import { UTC, parseDay, parseTimezone } from '@etlo/calendar'
import { hashKey } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { runMomentAt, systemClock } from '../shared/clock.ts'
import type { DashboardFilter, WidgetDef } from '../shared/types.ts'
import {
  cleanup,
  duckdbOf,
  metaOf,
  openTestEngine,
  workspaceOf,
  writeProjectTimezone,
} from '../testing/harness.ts'
import { ProjectClock } from '../workspace/project-clock.ts'
import { compileFilters, emptyQuery } from './filters.ts'
import { dashboardScope, WidgetCache } from './widgets.ts'

afterEach(cleanup)

const TODAY = parseDay('2026-10-22')!

const filters: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
  {
    id: 'owner',
    label: 'Owner',
    type: 'select',
    multiple: true,
    options: 'select distinct owner from models.deals',
  },
  { id: 'stage', label: 'Stage', type: 'select', options: ['open', 'won'] },
  { id: 'q', label: 'Search', type: 'text' },
  { id: 'min', label: 'Minimum', type: 'number', default: 100 },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'week' },
]

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'table',
  sql: '',
  ...overrides,
})

describe('WidgetCache clock rollover', () => {
  test('a complete-periods widget expires with the day, or keeps its hour clock', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const projectClock = new ProjectClock({
      workspace: workspaceOf(engine),
      warehouse: db,
      clock: systemClock,
    })
    await projectClock.load()
    const cache = new WidgetCache(db, metaOf(engine).widgetCache, () => projectClock.localTime)
    const query = {
      sql: 'select 1 as value',
      params: {},
      filters: [],
      grain: 'week' as const,
      grainFilter: 'grain',
      grainColumn: 'occurred_at',
      comparison: null,
      breakdown: null,
      boundsByPlaceholder: new Map(),
    }
    const run = async (overrides: Partial<WidgetDef>, at: string) =>
      (
        await cache.runWidget({
          scope: dashboardScope('d'),
          widget: widget({ sql: query.sql, ...overrides }),
          query,
          variant: null,
          revisions: new Map(),
          moment: runMomentAt(new Date(at), UTC),
        })
      ).widget

    const complete = { id: 'complete', completePeriodsOnly: true }
    expect((await run(complete, '2026-10-22T09:00:00Z')).cached).toBe(false)
    expect((await run(complete, '2026-10-22T23:59:00Z')).cached).toBe(true)
    expect((await run(complete, '2026-10-23T00:01:00Z')).cached).toBe(false)

    const hourly = { id: 'hourly', completePeriodsOnly: true, clock: 'hour' as const }
    expect((await run(hourly, '2026-10-22T09:00:00Z')).cached).toBe(false)
    expect((await run(hourly, '2026-10-22T09:45:00Z')).cached).toBe(true)
    expect((await run(hourly, '2026-10-22T10:00:00Z')).cached).toBe(false)

    const timeless = { id: 'timeless' }
    expect((await run(timeless, '2026-10-22T09:00:00Z')).cached).toBe(false)
    expect((await run(timeless, '2027-01-01T00:00:00Z')).cached).toBe(true)
  })

  test("an hour clock turns with each UTC hour and at the project's midnight, so no two runs a day apart share a cache entry", async () => {
    const engine = await openTestEngine()
    const { root } = workspaceOf(engine)
    const db = duckdbOf(engine)
    const projectClock = new ProjectClock({
      workspace: workspaceOf(engine),
      warehouse: db,
      clock: systemClock,
    })
    const cache = new WidgetCache(db, metaOf(engine).widgetCache, () => projectClock.localTime)
    const sql = 'select 1 as value'
    const hourlyWidget = widget({ id: 'hourly', sql, clock: 'hour' })
    const runAt = async (at: string, timezone: string) =>
      cache.runWidget({
        scope: dashboardScope('d'),
        widget: hourlyWidget,
        query: emptyQuery(sql),
        variant: null,
        revisions: new Map(),
        moment: runMomentAt(new Date(at), parseTimezone(timezone)!),
      })

    await writeProjectTimezone(root, 'Asia/Kolkata')
    await projectClock.load()
    const beforeMidnight = await runAt('2026-11-01T18:29:00Z', 'Asia/Kolkata')
    expect(beforeMidnight.widget.cached).toBe(false)
    const sameBucket = await runAt('2026-11-01T18:10:00Z', 'Asia/Kolkata')
    expect(sameBucket.widget.cached).toBe(true)
    const afterMidnight = await runAt('2026-11-01T18:31:00Z', 'Asia/Kolkata')
    expect(afterMidnight.widget.cached).toBe(false)
    expect(afterMidnight.reading.clockBucket).not.toBe(beforeMidnight.reading.clockBucket)
    const nextDayBeforeMidnight = await runAt('2026-11-02T18:29:00Z', 'Asia/Kolkata')
    expect(nextDayBeforeMidnight.widget.cached).toBe(false)
    expect(nextDayBeforeMidnight.reading.clockBucket).not.toBe(afterMidnight.reading.clockBucket)

    await writeProjectTimezone(root, 'Europe/Berlin')
    await projectClock.load()
    const dstStart = await runAt('2026-10-24T22:30:00Z', 'Europe/Berlin')
    expect(dstStart.widget.cached).toBe(false)
    const dstEnd = await runAt('2026-10-25T22:30:00Z', 'Europe/Berlin')
    expect(dstEnd.widget.cached).toBe(false)
    expect(dstEnd.reading.clockBucket).not.toBe(dstStart.reading.clockBucket)
  })
})

describe('WidgetCache filter sensitivity and UTC hash stability', () => {
  const revisions = new Map([['models.deals', 3]])
  const moment = runMomentAt(new Date('2026-10-22T12:00:00Z'), UTC)
  const compile = (sql: string, values = {}) => compileFilters(sql, filters, values, TODAY)

  async function openDealsCache() {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const { widgetCache } = metaOf(engine)
    await db.stageModel(
      'deals',
      "select 'Ada' as owner, timestamptz '2026-10-20 12:00:00+00' as closed_at union all select 'Bo' as owner, timestamptz '2026-10-21 12:00:00+00' as closed_at",
    )
    await db.publishStagedModel('deals')
    const projectClock = new ProjectClock({
      workspace: workspaceOf(engine),
      warehouse: db,
      clock: systemClock,
    })
    await projectClock.load()
    let selects = 0
    const trackedDb: Warehouse = Object.assign(Object.create(db), {
      select: (...args: Parameters<Warehouse['select']>) => {
        selects++
        return db.select(...args)
      },
    })
    const cache = new WidgetCache(trackedDb, widgetCache, () => projectClock.localTime)
    const requestFor = (sql: string, values = {}) => ({
      scope: dashboardScope('d'),
      widget: widget({ sql }),
      query: compile(sql, values),
      variant: null,
      revisions,
      moment,
    })
    return {
      widgetCache,
      selects: () => selects,
      run: async (sql: string, values = {}) => (await cache.runWidget(requestFor(sql, values))).widget,
      prepare: (sql: string, values = {}) => cache.prepareWidget(requestFor(sql, values)),
    }
  }

  test('unfiltered widgets keep their legacy UTC cache entry whatever the filter values', async () => {
    const { widgetCache, selects, run } = await openDealsCache()
    const sql = 'select count(*) as value from models.deals'
    const legacy = hashKey([sql, [['models.deals', 3]], null])
    widgetCache.saveWidget({
      ref: 'd/w',
      key: legacy,
      result: {
        columns: [{ name: 'value', type: 'BIGINT', kind: 'number' }],
        rows: [{ value: 999 }],
      },
      computedAt: '2026-10-01T00:00:00.000Z',
      durationMs: 2,
    })

    expect(await run(sql)).toMatchObject({ cached: true, result: { rows: [{ value: 999 }] } })
    expect(await run(sql, { owner: ['Ada'], period: 'this_month' })).toMatchObject({
      cached: true,
      result: { rows: [{ value: 999 }] },
    })
    expect(selects()).toBe(0)
  })

  test('filtered widgets vary only by the filters they reference', async () => {
    const { run, prepare } = await openDealsCache()
    const sql = 'select count(*) as value from models.deals where true [[and owner in {{owner}}]]'

    expect(await run(sql, { owner: ['Ada'] })).toMatchObject({
      cached: false,
      result: { rows: [{ value: 1 }] },
    })
    expect(await run(sql, { owner: ['Ada'], period: 'this_month' })).toMatchObject({
      cached: true,
      result: { rows: [{ value: 1 }] },
    })
    expect(await run(sql, { owner: ['Ada'], period: 'last_month' })).toMatchObject({
      cached: true,
      result: { rows: [{ value: 1 }] },
    })
    expect(await run(sql, { owner: ['Bo'] })).toMatchObject({
      cached: false,
      result: { rows: [{ value: 1 }] },
    })
    expect(await run(sql)).toMatchObject({
      cached: false,
      result: { rows: [{ value: 2 }] },
    })

    const ada = await prepare(sql, { owner: ['Ada'] })
    const bo = await prepare(sql, { owner: ['Bo'] })
    const unfiltered = await prepare(sql)
    expect(ada.cacheKey).not.toBe(bo.cacheKey)
    expect(ada.cacheKey).not.toBe(unfiltered.cacheKey)
  })

  test('a widget that buckets by the grain has an entry per grain', async () => {
    const { run } = await openDealsCache()
    const sql = 'select {{grain: closed_at}} as bucket, count(*) as n from models.deals group by 1'

    expect((await run(sql)).cached).toBe(false)
    expect((await run(sql, { grain: 'week' })).cached).toBe(true)
    expect((await run(sql, { grain: 'week', owner: ['Ada'] })).cached).toBe(true)
    expect((await run(sql, { grain: 'day' })).cached).toBe(false)
    expect((await run(sql, { grain: 'month' })).cached).toBe(false)
  })

  test('an auto grain caches by the grain it resolved to, so periods of one grain share an entry', async () => {
    const { run } = await openDealsCache()
    const sql = 'select {{grain: closed_at}} as bucket, count(*) as n from models.deals group by 1'

    expect((await run(sql, { grain: 'auto', period: 'last_7_days' })).cached).toBe(false)
    expect((await run(sql, { grain: 'auto', period: 'this_month' })).cached).toBe(true)
    expect((await run(sql, { grain: 'day' })).cached).toBe(true)
    expect((await run(sql, { grain: 'auto', period: 'all_time' })).cached).toBe(false)
    expect((await run(sql, { grain: 'auto', period: 'last_12_months' })).cached).toBe(false)
    expect((await run(sql, { grain: 'month' })).cached).toBe(true)
  })
})
