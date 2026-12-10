import { afterEach, describe, expect, test } from 'bun:test'
import { UTC, parseTimezone } from '@etlo/calendar'
import type { Engine } from '../engine.ts'
import {
  cleanup,
  closeTestEngine,
  demoEngine,
  duckdbOf,
  openTestEngine,
  owner,
  workspaceOf,
  writeProjectTimezone,
} from '../testing/harness.ts'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

describe('the project timezone', () => {
  const zone = (name: string) => parseTimezone(name)!
  const GRAINS = ['day', 'week', 'month', 'quarter', 'year'] as const

  const bucketsOf = async (engine: Engine, values: Record<string, string> = {}) => {
    const view = await engine.dashboard(owner, 'tz', values)
    const [widget] = view.widgets
    expect(widget!.error).toBeNull()
    return widget!.result!.rows.map((row) => [String(row.bucket).slice(0, 10), row.events])
  }

  const grainDashboard = (sql: string): DashboardDef => ({
    id: 'tz',
    title: 'TZ',
    filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'day' }],
    blocks: [w('events', 'bar', { x: 'bucket', y: 'events', sql })],
  })

  const twoRows = (before: string, after: string) =>
    `select {{grain: ts}} as bucket, count(*) as events from (values (timestamp '${before}'), (timestamp '${after}')) t(ts) group by 1 order by 1`

  const yearEnd = [
    { timezone: 'Europe/Berlin', before: '2028-12-31 22:30:00', after: '2028-12-31 23:30:00' },
    { timezone: 'America/New_York', before: '2029-01-01 04:30:00', after: '2029-01-01 05:30:00' },
  ]
  for (const { timezone, before, after } of yearEnd) {
    test(`in ${timezone}, a row just after local midnight is in the local day's bucket, at every grain`, async () => {
      const engine = await openTestEngine({
        projectTimezone: timezone,
        clock: () => new Date('2029-03-01T12:00:00Z'),
      })
      expect((await engine.saveDashboard(owner, grainDashboard(twoRows(before, after)))).result.saved).toBe(
        true,
      )
      const lastBucketOf2028 = {
        day: '2028-12-31',
        week: '2028-12-25',
        month: '2028-12-01',
        quarter: '2028-10-01',
        year: '2028-01-01',
      }
      for (const grain of GRAINS) {
        expect(await bucketsOf(engine, { grain })).toEqual([
          [lastBucketOf2028[grain], 1],
          ['2029-01-01', 1],
        ])
      }
    })
  }

  const periodDashboard = (blocks: WidgetDef[]): DashboardDef => ({
    id: 'tz',
    title: 'TZ',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-11-03..2026-11-09' }],
    blocks,
  })

  const timestamps = (values: string[]) => values.map((value) => `(timestamp '${value}')`).join(', ')
  const dates = (values: string[]) => values.map((value) => `(date '${value}')`).join(', ')

  const localWeek = [
    {
      timezone: 'Europe/Berlin',
      inside: ['2026-11-02 23:00:00', '2026-11-09 22:59:59'],
      outside: ['2026-11-02 22:59:59', '2026-11-09 23:00:00'],
      previousInside: ['2026-10-26 23:00:00', '2026-11-02 22:59:59'],
      previousOutside: ['2026-10-26 22:59:59', '2026-11-02 23:00:00'],
    },
    {
      timezone: 'America/New_York',
      inside: ['2026-11-03 05:00:00', '2026-11-10 04:59:59'],
      outside: ['2026-11-03 04:59:59', '2026-11-10 05:00:00'],
      previousInside: ['2026-10-27 04:00:00', '2026-11-03 04:59:59'],
      previousOutside: ['2026-10-27 03:59:59', '2026-11-03 05:00:00'],
    },
  ]
  for (const { timezone, inside, outside, previousInside, previousOutside } of localWeek) {
    test(`in ${timezone}, a period and its comparison period hold exactly their local days, on a timestamp and on a date column`, async () => {
      const engine = await openTestEngine({
        projectTimezone: timezone,
        clock: () => new Date('2026-11-20T12:00:00Z'),
      })
      const all = [...new Set([...inside, ...outside, ...previousInside, ...previousOutside])]
      const days = ['2026-10-26', '2026-10-27', '2026-11-02', '2026-11-03', '2026-11-09', '2026-11-10']
      const listed = (placeholder: string, rows: string) =>
        `select strftime(v, '%Y-%m-%d %H:%M:%S') as v from (values ${rows}) t(v) where ${placeholder} order by 1`
      const saved = await engine.saveDashboard(
        owner,
        periodDashboard([
          w('stamps', 'table', { sql: listed('{{period: v}}', timestamps(all)) }),
          w('previous_stamps', 'table', { sql: listed('{{period.previous: v}}', timestamps(all)) }),
          w('days', 'table', { sql: listed('{{period: v}}', dates(days)) }),
          w('previous_days', 'table', { sql: listed('{{period.previous: v}}', dates(days)) }),
        ]),
      )
      expect(saved.result.saved).toBe(true)
      const view = await engine.dashboard(owner, 'tz')
      const values = (id: string) => {
        const widget = view.widgets.find((candidate) => candidate.id === id)!
        expect(widget.error).toBeNull()
        return widget.result!.rows.map((row) => row.v)
      }
      expect(values('stamps')).toEqual(inside)
      expect(values('previous_stamps')).toEqual(previousInside)
      expect(values('days')).toEqual(['2026-11-03 00:00:00', '2026-11-09 00:00:00'])
      expect(values('previous_days')).toEqual(['2026-10-27 00:00:00', '2026-11-02 00:00:00'])
    })
  }

  test('a calendar date is never moved, by local_time or by a grain', async () => {
    const engine = await openTestEngine({ projectTimezone: 'America/New_York' })
    const sql =
      "select strftime(local_time(d), '%Y-%m-%d %H:%M:%S') as moved, {{grain: d}} as bucket, 1 as events from (values (date '2026-11-03')) t(d)"
    expect((await engine.saveDashboard(owner, grainDashboard(sql))).result.saved).toBe(true)
    const [widget] = (await engine.dashboard(owner, 'tz')).widgets
    expect(widget!.error).toBeNull()
    expect(widget!.result!.rows).toEqual([
      { moved: '2026-11-03 00:00:00', bucket: '2026-11-03 00:00:00', events: 1 },
    ])
  })

  const dayCuts = [
    {
      timezone: 'Europe/Berlin',
      day: '2026-03-29',
      rows: ['2026-03-28 22:59:59', '2026-03-28 23:00:00', '2026-03-29 21:59:59', '2026-03-29 22:00:00'],
    },
    {
      timezone: 'America/New_York',
      day: '2026-11-01',
      rows: ['2026-11-01 03:59:59', '2026-11-01 04:00:00', '2026-11-02 04:59:59', '2026-11-02 05:00:00'],
    },
    {
      timezone: 'Asia/Kolkata',
      day: '2026-11-21',
      rows: ['2026-11-20 18:29:59', '2026-11-20 18:30:00', '2026-11-21 18:29:59', '2026-11-21 18:30:00'],
    },
  ]
  for (const { timezone, day, rows } of dayCuts) {
    test(`in ${timezone}, ${day} is one bucket and one period, from its local midnight to the next`, async () => {
      const engine = await openTestEngine({
        projectTimezone: timezone,
        clock: () => new Date('2026-12-15T12:00:00Z'),
      })
      const sql = `select {{grain: ts}} as bucket, count(*) as events from (values ${timestamps(rows)}) t(ts) group by 1 order by 1`
      expect((await engine.saveDashboard(owner, grainDashboard(sql))).result.saved).toBe(true)
      const buckets = await bucketsOf(engine)
      expect(buckets.map(([bucket]) => bucket)).toHaveLength(3)
      expect(buckets[1]).toEqual([day, 2])

      const counted = `select count(*) as value from (values ${timestamps(rows)}) t(ts) where {{period: ts}}`
      const saved = await engine.saveDashboard(owner, {
        ...periodDashboard([w('count', 'kpi', { sql: counted })]),
        filters: [{ id: 'period', label: 'Period', type: 'date_range', default: `${day}..${day}` }],
      })
      expect(saved.result.saved).toBe(true)
      expect((await engine.dashboard(owner, 'tz')).widgets[0]!.result!.rows).toEqual([{ value: 2 }])
    })
  }

  const dailyLocalNoons = (timezone: string, days: string[]) =>
    days.map((day) => `(timezone('${timezone}', timestamp '${day} 12:00:00')::timestamp)`).join(', ')

  const projectToday = [
    {
      timezone: 'America/New_York',
      now: '2026-11-05T03:00:00Z',
      closed: ['2026-11-01', '2026-11-02', '2026-11-03'],
      open: '2026-11-04',
    },
    {
      timezone: 'Europe/Berlin',
      now: '2026-11-04T23:30:00Z',
      closed: ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'],
      open: '2026-11-05',
    },
  ]
  for (const { timezone, now, closed, open } of projectToday) {
    test(`in ${timezone}, complete periods only drops the bucket that contains the project's today, and only that one`, async () => {
      const engine = await openTestEngine({ projectTimezone: timezone, clock: () => new Date(now) })
      const rows = dailyLocalNoons(timezone, [...closed, open])
      const sql = `select {{grain: ts}} as bucket, count(*) as events from (values ${rows}) t(ts) group by 1 order by 1`
      const dashboard = grainDashboard(sql)
      dashboard.blocks = [w('events', 'bar', { x: 'bucket', y: 'events', sql, completePeriodsOnly: true })]
      expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)
      expect(await bucketsOf(engine)).toEqual(closed.map((day) => [day, 1]))
    })
  }

  test("a day-clocked result is cached until the project's midnight, not UTC's", async () => {
    let now = new Date('2026-11-04T23:30:00Z')
    const engine = await openTestEngine({ projectTimezone: 'America/New_York', clock: () => now })
    const dashboard = grainDashboard('select 1 as bucket, 1 as events')
    dashboard.blocks = [
      w('events', 'bar', { x: 'bucket', y: 'events', sql: 'select 1 as bucket, 1 as events', clock: 'day' }),
    ]
    await engine.saveDashboard(owner, dashboard)
    const cached = async () => (await engine.dashboard(owner, 'tz')).widgets[0]!.cached

    expect(await cached()).toBe(true)
    now = new Date('2026-11-05T00:30:00Z')
    expect(await cached()).toBe(true)
    now = new Date('2026-11-05T04:59:59Z')
    expect(await cached()).toBe(true)
    now = new Date('2026-11-05T05:00:00Z')
    expect(await cached()).toBe(false)
    expect(await cached()).toBe(true)
  })

  test('the project timezone is part of a result: the file naming another one gives new rows, not the cached ones', async () => {
    const clock = () => new Date('2029-03-01T12:00:00Z')
    const berlin = await openTestEngine({ projectTimezone: 'Europe/Berlin', clock, inMemory: false })
    const root = workspaceOf(berlin).root
    const sql = twoRows('2028-12-31 23:30:00', '2029-01-01 04:30:00')
    await berlin.saveDashboard(owner, grainDashboard(sql))
    const inBerlin = await berlin.dashboard(owner, 'tz')
    expect(inBerlin.timezone).toBe(zone('Europe/Berlin'))
    expect(inBerlin.widgets[0]!.result!.rows).toEqual([{ bucket: '2029-01-01 00:00:00', events: 2 }])
    await closeTestEngine(berlin)

    const newYork = await openTestEngine({ root, projectTimezone: 'America/New_York', clock })
    const inNewYork = await newYork.dashboard(owner, 'tz')
    expect(inNewYork.timezone).toBe(zone('America/New_York'))
    expect(inNewYork.widgets[0]).toMatchObject({ cached: false })
    expect(inNewYork.widgets[0]!.result!.rows).toEqual([{ bucket: '2028-12-31 00:00:00', events: 2 }])
  })

  test('after a change, an undo and a hand edit, a dashboard shows rows cut in the timezone now in the file, not cached ones', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2029-03-01T12:00:00Z') })
    await engine.saveDashboard(owner, grainDashboard(twoRows('2028-12-31 23:30:00', '2029-01-01 04:30:00')))
    const shown = async () => {
      const view = await engine.dashboard(owner, 'tz')
      return { timezone: view.timezone, cached: view.widgets[0]!.cached, rows: view.widgets[0]!.result!.rows }
    }
    const inUtc = [
      { bucket: '2028-12-31 00:00:00', events: 1 },
      { bucket: '2029-01-01 00:00:00', events: 1 },
    ]
    expect(await shown()).toMatchObject({ timezone: UTC, rows: inUtc })

    const { commit } = await engine.setProjectTimezone(owner, 'Europe/Berlin')
    expect(await shown()).toEqual({
      timezone: zone('Europe/Berlin'),
      cached: true,
      rows: [{ bucket: '2029-01-01 00:00:00', events: 2 }],
    })

    await engine.undo(owner, { id: commit! })
    expect(await shown()).toMatchObject({ timezone: UTC, rows: inUtc })

    await writeProjectTimezone(workspaceOf(engine).root, 'America/New_York')
    expect(await shown()).toEqual({
      timezone: zone('America/New_York'),
      cached: false,
      rows: [{ bucket: '2028-12-31 00:00:00', events: 2 }],
    })
  })

  test('a name in the file that is not a timezone is a problem the project timezone reports, and the dashboards open on UTC days', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2029-03-01T12:00:00Z') })
    await engine.saveDashboard(owner, grainDashboard(twoRows('2028-12-31 23:30:00', '2029-01-01 04:30:00')))
    await engine.setProjectTimezone(owner, 'Europe/Berlin')

    await writeProjectTimezone(workspaceOf(engine).root, 'Europe/Berlinn')
    const view = await engine.dashboard(owner, 'tz')
    expect(view.timezone).toBe(UTC)
    expect(view.widgets[0]!.result!.rows).toHaveLength(2)
    const read = await engine.projectTimezone(owner)
    expect(read).toMatchObject({ kind: 'problem', timezone: UTC })
    expect(read.kind === 'problem' && read.problem).toContain('"Europe/Berlinn"')
  })

  test('a period compiles to a comparison on the bare column, so the scan of a table is still cut by it', async () => {
    const engine = await openTestEngine({
      projectTimezone: 'America/New_York',
      clock: () => new Date('2026-11-20T12:00:00Z'),
    })
    await engine.saveModel(
      owner,
      'events',
      "select timestamp '2026-01-01' + to_minutes(i * 7) as ts, date '2026-01-01' + (i % 360)::int as d from range(100000) r(i)",
    )
    const sql = 'select count(*) as value from models.events where {{period: ts}} and {{period: d}}'
    await engine.saveDashboard(owner, periodDashboard([w('count', 'kpi', { sql })]))
    const compiled = await engine.widgetSql(owner, 'tz', 'count')
    const [plan] = await duckdbOf(engine).rows<{ explain_value: string }>(`explain ${compiled.sql}`)
    const scanFilters = plan!.explain_value.replace(/[│\s]+/g, ' ')
    expect(scanFilters).toContain('Seq Scan')
    expect(scanFilters).toContain(
      "Filters: (ts >= '2026-11-03 05:00:00'::TIMESTAMP) AND (ts < '2026-11-10 05:00:00'::TIMESTAMP)",
    )
    expect(scanFilters).toContain("(d >= '2026-11-03'::DATE) AND (d < '2026-11-10'::DATE)")
  })

  for (const written of [undefined, 'Europe/Berln']) {
    test(`with ${written === undefined ? 'no project file' : `the file naming "${written}"`}, days start at midnight UTC and the dashboards open`, async () => {
      const engine = await openTestEngine({
        projectTimezone: written,
        clock: () => new Date('2029-03-01T12:00:00Z'),
      })
      await engine.saveDashboard(owner, grainDashboard(twoRows('2028-12-31 23:30:00', '2029-01-01 04:30:00')))
      const view = await engine.dashboard(owner, 'tz')
      expect(view.timezone).toBe(UTC)
      expect(await bucketsOf(engine)).toEqual([
        ['2028-12-31', 1],
        ['2029-01-01', 1],
      ])
    })
  }

  test('in a UTC project, every bucket reads as the plain truncation of its column did, timestamp or date', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2029-03-01T12:00:00Z') })
    const rows =
      "select timestamp '2028-01-01' + to_minutes(n * 997) as ts, date '2028-01-01' + (n % 700)::int as d from range(0, 1000) t(n)"
    for (const grain of GRAINS) {
      const sql = `select {{grain: ts}} as bucket, {{grain: d}} as day_bucket, date_trunc('${grain}', ts) as plain, date_trunc('${grain}', d) as plain_day from (${rows})`
      await engine.saveDashboard(owner, { ...grainDashboard(sql), blocks: [w('events', 'table', { sql })] })
      const [widget] = (await engine.dashboard(owner, 'tz', { grain })).widgets
      expect(widget!.error).toBeNull()
      expect(widget!.result!.columns.map((column) => column.type)).toEqual([
        'TIMESTAMP',
        'TIMESTAMP',
        'TIMESTAMP',
        'TIMESTAMP',
      ])
      const buckets = widget!.result!.rows
      expect(buckets.map((row) => [row.bucket, row.day_bucket])).toEqual(
        buckets.map((row) => [row.plain, row.plain_day]),
      )
    }
  })

  test("west of UTC, the demo's monthly model and a monthly widget on the same deals agree at every month's edge", async () => {
    const engine = await demoEngine()
    await engine.setProjectTimezone(owner, 'America/New_York')
    const sql =
      'select {{grain: closed_at}} as bucket, count(*) as closed, coalesce(sum(amount) filter (where is_won), 0) as won from models.deals where is_closed group by 1 order by 1'
    const monthly: DashboardDef = {
      id: 'tz',
      title: 'TZ',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'month' }],
      blocks: [w('monthly', 'table', { sql })],
    }
    expect((await engine.saveDashboard(owner, monthly)).result.saved).toBe(true)
    const [widget] = (await engine.dashboard(owner, 'tz')).widgets
    expect(widget!.error).toBeNull()
    const fromWidget = widget!.result!.rows.map((row) => [
      String(row.bucket).slice(0, 10),
      row.closed,
      row.won,
    ])

    const months = async (query: string) =>
      (await engine.query(owner, query)).rows.map((row) => [row.month, row.closed, row.won])
    const fromModel = await months(
      "select strftime(month, '%Y-%m-%d') as month, closed_deals as closed, won_revenue as won from models.monthly_revenue order by 1",
    )
    const onUtcMonths = await months(
      "select strftime(date_trunc('month', closed_at), '%Y-%m-%d') as month, count(*) as closed, coalesce(sum(amount) filter (where is_won), 0) as won from models.deals where is_closed group by 1 order by 1",
    )

    expect(fromModel).toEqual(fromWidget)
    expect(onUtcMonths).not.toEqual(fromModel)
  })
})
