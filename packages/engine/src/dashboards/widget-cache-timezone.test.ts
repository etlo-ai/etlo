import { afterEach, describe, expect, test } from 'bun:test'
import { UTC } from '@etlo/calendar'
import type { Warehouse } from '../db/warehouse.ts'
import { runMomentAt, systemClock } from '../shared/clock.ts'
import type { DashboardDef, QueryResult, WidgetDef } from '../shared/types.ts'
import {
  cleanup,
  duckdbOf,
  metaOf,
  openTestEngine,
  workspaceOf,
  writeProjectTimezone,
} from '../testing/harness.ts'
import { ProjectClock } from '../workspace/project-clock.ts'
import {
  planDashboardStream,
  type DashboardStreamTailFrame,
  type DashboardStreamWidgetFrame,
} from './dashboard-stream.ts'
import { emptyQuery } from './filters.ts'
import { dashboardScope, WidgetCache } from './widgets.ts'

afterEach(cleanup)

const SQL = "select strftime(local_time(timestamptz '2029-01-01 04:30:00+00'), '%H:%M') as shown_at"

const WIDGET: WidgetDef = {
  id: 'tz_widget',
  title: 'TZ',
  type: 'table',
  sql: SQL,
}

interface PathOutcome {
  readonly cached: boolean
  readonly shownAt: unknown
}

type WritePathName =
  | 'runWidget'
  | 'prepareWidget.run'
  | 'checkWidget.commitCache'
  | 'exploreWidget'
  | 'filterOptions'

const WRITE_PATHS: readonly WritePathName[] = [
  'runWidget',
  'prepareWidget.run',
  'checkWidget.commitCache',
  'exploreWidget',
  'filterOptions',
]

async function runWritePath(cache: WidgetCache, db: Warehouse, path: WritePathName): Promise<PathOutcome> {
  const moment = runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC)
  const query = emptyQuery(SQL)
  const revisions = new Map<string, number>()

  switch (path) {
    case 'runWidget': {
      const outcome = await cache.runWidget({
        scope: dashboardScope('tz_dash'),
        widget: WIDGET,
        query,
        variant: null,
        revisions,
        moment,
      })
      return { cached: outcome.widget.cached, shownAt: outcome.widget.result?.rows[0]?.shown_at }
    }
    case 'prepareWidget.run': {
      const prepared = await cache.prepareWidget({
        scope: dashboardScope('tz_dash'),
        widget: WIDGET,
        query,
        variant: null,
        revisions,
        moment,
      })
      const hit = await prepared.cached()
      if (hit) return { cached: true, shownAt: hit.result?.rows[0]?.shown_at }
      const outcome = await prepared.run()
      if (outcome.kind !== 'computed') throw new Error('expected computed')
      return { cached: outcome.widget.cached, shownAt: outcome.widget.result?.rows[0]?.shown_at }
    }
    case 'checkWidget.commitCache': {
      const checked = await cache.checkWidget({
        scope: dashboardScope('tz_dash'),
        widget: WIDGET,
        query,
        revisions,
        moment,
        validate: () => null,
      })
      if (!checked.ok) throw new Error(checked.error)
      await checked.commitCache()
      return { cached: checked.widget.cached, shownAt: checked.widget.result?.rows[0]?.shown_at }
    }
    case 'exploreWidget': {
      const explored = await cache.exploreWidget<{ result: QueryResult }>({
        dashboardId: 'tz_dash',
        widget: WIDGET,
        query,
        revisions,
        moment,
        compute: async () => {
          const { truncated: _, ...selected } = await db.select(SQL, 100)
          return { kind: 'ok', payload: { result: selected } }
        },
      })
      if (explored.kind !== 'ok') {
        throw new Error(explored.kind === 'error' ? explored.error : explored.reason)
      }
      return { cached: explored.widget.cached, shownAt: explored.payload.result.rows[0]?.shown_at }
    }
    case 'filterOptions': {
      const options = await cache.filterOptions({
        dashboardId: 'tz_dash',
        filterId: 'tz_filter',
        sql: SQL,
        revisions,
        timezone: UTC,
      })
      if (!options.ok) throw new Error(options.error)
      return { cached: options.cached, shownAt: options.result.rows[0]?.shown_at }
    }
  }
}

describe('WidgetCache local_time stability guard across all five write paths', () => {
  for (const path of WRITE_PATHS) {
    test(`${path}: timezone mismatch returns computed rows without caching`, async () => {
      const engine = await openTestEngine()
      const { root } = workspaceOf(engine)
      const db = duckdbOf(engine)
      const projectClock = new ProjectClock({
        workspace: workspaceOf(engine),
        warehouse: db,
        clock: systemClock,
      })
      const cache = new WidgetCache(db, metaOf(engine).widgetCache, () => projectClock.localTime)

      await writeProjectTimezone(root, 'Asia/Kolkata')
      await projectClock.load()
      expect(await runWritePath(cache, db, path)).toEqual({ cached: false, shownAt: '10:00' })

      await writeProjectTimezone(root, 'UTC')
      await projectClock.load()
      expect(await runWritePath(cache, db, path)).toEqual({ cached: false, shownAt: '04:30' })
      expect(await runWritePath(cache, db, path)).toEqual({ cached: true, shownAt: '04:30' })
    })

    test(`${path}: ABA timezone flip during execution returns computed rows without caching`, async () => {
      const engine = await openTestEngine()
      const { root } = workspaceOf(engine)
      const db = duckdbOf(engine)
      const projectClock = new ProjectClock({
        workspace: workspaceOf(engine),
        warehouse: db,
        clock: systemClock,
      })
      const switchTo = async (timezone: string) => {
        await writeProjectTimezone(root, timezone)
        await projectClock.load()
      }
      let racing = true
      const racingDb: Warehouse = Object.assign(Object.create(db), {
        select: async (...args: Parameters<Warehouse['select']>) => {
          if (!racing) return db.select(...args)
          racing = false
          await switchTo('Asia/Kolkata')
          try {
            return await db.select(...args)
          } finally {
            await switchTo('UTC')
          }
        },
      })
      const cache = new WidgetCache(racingDb, metaOf(engine).widgetCache, () => projectClock.localTime)

      await switchTo('UTC')
      expect(await runWritePath(cache, racingDb, path)).toEqual({ cached: false, shownAt: '10:00' })
      expect(await runWritePath(cache, racingDb, path)).toEqual({ cached: false, shownAt: '04:30' })
    })

    test(`${path}: run ending while local_time is being defined caches nothing`, async () => {
      const engine = await openTestEngine()
      const { root } = workspaceOf(engine)
      const db = duckdbOf(engine)
      let runsDuringDefinition = 0
      let projectClock!: ProjectClock
      const cache = new WidgetCache(db, metaOf(engine).widgetCache, () => projectClock.localTime)
      const interceptingDb: Warehouse = Object.assign(Object.create(db), {
        defineLocalTime: async (timezone: Parameters<Warehouse['defineLocalTime']>[0]) => {
          await db.defineLocalTime(timezone)
          if (runsDuringDefinition-- > 0) {
            expect(await runWritePath(cache, db, path)).toEqual({ cached: false, shownAt: '10:00' })
          }
        },
      })
      projectClock = new ProjectClock({
        workspace: workspaceOf(engine),
        warehouse: interceptingDb,
        clock: systemClock,
      })

      await writeProjectTimezone(root, 'UTC')
      await projectClock.load()
      await writeProjectTimezone(root, 'Asia/Kolkata')
      runsDuringDefinition = 1
      await projectClock.load()
      await writeProjectTimezone(root, 'UTC')
      await projectClock.load()
      expect(await runWritePath(cache, db, path)).toEqual({ cached: false, shownAt: '04:30' })
    })
  }

  test('dashboard stream emits cacheKey: null on timezone race so known requests are not poisoned', async () => {
    const engine = await openTestEngine()
    const { root } = workspaceOf(engine)
    const db = duckdbOf(engine)
    const projectClock = new ProjectClock({
      workspace: workspaceOf(engine),
      warehouse: db,
      clock: systemClock,
    })
    const switchTo = async (timezone: string) => {
      await writeProjectTimezone(root, timezone)
      await projectClock.load()
    }
    let racing = true
    const racingDb: Warehouse = Object.assign(Object.create(db), {
      select: async (...args: Parameters<Warehouse['select']>) => {
        if (!racing) return db.select(...args)
        racing = false
        await switchTo('Asia/Kolkata')
        try {
          return await db.select(...args)
        } finally {
          await switchTo('UTC')
        }
      },
    })
    const cache = new WidgetCache(racingDb, metaOf(engine).widgetCache, () => projectClock.localTime)
    const dashboard: DashboardDef = { id: 'tz_stream', title: 'TZ Stream', blocks: [WIDGET] }
    const streamContext = {
      db: racingDb,
      cache,
      clock: () => runMomentAt(new Date('2026-10-23T12:00:00Z'), projectClock.timezone.timezone),
      mask: async (texts: string[]) => texts,
      fingerprints: new Map<string, string>(),
    }

    await switchTo('UTC')
    const firstPlan = await planDashboardStream(streamContext, dashboard, {}, new Map(), [], {})
    expect(firstPlan.pendingCount).toBe(1)
    const firstFrames: DashboardStreamTailFrame[] = []
    await firstPlan.stream((frame) => firstFrames.push(frame))
    const firstWidget = firstFrames.find(
      (frame): frame is DashboardStreamWidgetFrame => frame.type === 'widget',
    )
    expect(firstWidget?.widget.result?.rows).toEqual([{ shown_at: '10:00' }])
    expect(firstWidget?.cacheKey).toBeNull()

    const known: Record<string, string> = { ...firstPlan.cacheKeys }
    if (firstWidget?.cacheKey) known[firstWidget.widget.id] = firstWidget.cacheKey

    const secondPlan = await planDashboardStream(streamContext, dashboard, {}, new Map(), [], known)
    expect(secondPlan.unchanged).toEqual([])
    expect(secondPlan.pendingCount).toBe(1)
    const secondFrames: DashboardStreamTailFrame[] = []
    await secondPlan.stream((frame) => secondFrames.push(frame))
    const secondWidget = secondFrames.find(
      (frame): frame is DashboardStreamWidgetFrame => frame.type === 'widget',
    )
    expect(secondWidget?.widget.result?.rows).toEqual([{ shown_at: '04:30' }])
    expect(secondWidget?.cacheKey).toBeString()

    const thirdPlan = await planDashboardStream(streamContext, dashboard, {}, new Map(), [], {
      [WIDGET.id]: secondWidget!.cacheKey!,
    })
    expect(thirdPlan.unchanged).toEqual([WIDGET.id])
    expect(thirdPlan.pendingCount).toBe(0)
  })

  test('checkWidget.commitCache skips saving when timezone switches during validate', async () => {
    const engine = await openTestEngine()
    const { root } = workspaceOf(engine)
    const db = duckdbOf(engine)
    const projectClock = new ProjectClock({
      workspace: workspaceOf(engine),
      warehouse: db,
      clock: systemClock,
    })
    const switchTo = async (timezone: string) => {
      await writeProjectTimezone(root, timezone)
      await projectClock.load()
    }
    const cache = new WidgetCache(db, metaOf(engine).widgetCache, () => projectClock.localTime)

    await switchTo('UTC')
    const checked = await cache.checkWidget({
      scope: dashboardScope('tz_dash'),
      widget: WIDGET,
      query: emptyQuery(SQL),
      revisions: new Map(),
      moment: runMomentAt(new Date('2026-10-23T12:00:00Z'), UTC),
      validate: async () => {
        await switchTo('Asia/Kolkata')
        return null
      },
    })
    if (!checked.ok) throw new Error(checked.error)
    await checked.commitCache()

    await switchTo('UTC')
    expect(await runWritePath(cache, db, 'checkWidget.commitCache')).toEqual({
      cached: false,
      shownAt: '04:30',
    })
  })
})
