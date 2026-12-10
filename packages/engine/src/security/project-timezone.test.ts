import { afterEach, describe, expect, test } from 'bun:test'
import { UTC, parseTimezone } from '@etlo/calendar'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PermissionDenied } from '../auth/principal.ts'
import type { DashboardDef } from '../shared/types.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  duckdbOf,
  member,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'

afterEach(cleanup)

const inBerlin = onceForAllTests(() => openTestEngine({ projectTimezone: 'Europe/Berlin' }))

const named = (name: string) => ({ kind: 'named' as const, timezone: parseTimezone(name)! })

const bucketed: DashboardDef = {
  id: 'tz',
  title: 'TZ',
  filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'day' }],
  blocks: [
    {
      id: 'events',
      title: 'Events',
      type: 'bar',
      x: 'bucket',
      y: 'events',
      sql: "select {{grain: ts}} as bucket, count(*) as events from (values (timestamp '2028-12-31 23:30:00')) t(ts) group by 1",
    },
  ],
}

describe('a project timezone written by hand', () => {
  const statements = [
    "UTC', cast(x as timestamptz)) as timestamp) end; create table main.written_by_hand as select 1 as x; --",
    'Europe/Berlin; create table main.written_by_hand as select 1 as x',
    "Europe/Berlin'",
  ]
  for (const written of statements) {
    test(`that is not a timezone never reaches a statement: ${JSON.stringify(written)}`, async () => {
      const engine = await openTestEngine({ projectTimezone: written })
      expect(await duckdbOf(engine).tables({ table: 'written_by_hand' })).toEqual([])
      await engine.saveDashboard(owner, bucketed)
      const view = await engine.dashboard(owner, 'tz')
      expect(view.timezone).toBe(UTC)
      expect(view.widgets[0]!.result!.rows).toEqual([{ bucket: '2028-12-31 00:00:00', events: 1 }])
    })
  }
})

function caller(port: number) {
  return (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
}

describe('the project timezone routes', () => {
  test('a viewer reads the project timezone and is refused setting it, by the server and by the engine', async () => {
    const engine = await inBerlin()
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)
    const entries = await engine.historyEntries(owner)

    const read = await request('GET', '/api/project/timezone')
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual({ kind: 'named', timezone: 'Europe/Berlin' })
    expect((await request('PUT', '/api/project/timezone', { timezone: 'Asia/Tokyo' })).status).toBe(403)
    await expect(engine.setProjectTimezone(viewer, 'Asia/Tokyo')).rejects.toBeInstanceOf(PermissionDenied)

    expect(await engine.historyEntries(owner)).toEqual(entries)
    expect(await engine.projectTimezone(owner)).toEqual(named('Europe/Berlin'))
  })

  const refused = [
    'Mars/Base',
    '+01:00',
    'Etc/GMT+5',
    'EST',
    "UTC', cast(x as timestamptz)) as timestamp) end; create table main.written_by_hand as select 1 as x; --",
  ]
  for (const timezone of refused) {
    test(`a value that is not a named region is refused and nothing is written: ${JSON.stringify(timezone)}`, async () => {
      const engine = await inBerlin()
      const file = join(workspaceOf(engine).root, 'project.json')
      const before = await readFile(file, 'utf8')
      const entries = await engine.historyEntries(owner)
      const request = caller(serveTestEngine(engine).port!)

      const response = await request('PUT', '/api/project/timezone', { timezone })
      expect(response.status).toBe(400)
      const { error } = (await response.json()) as { error: string }
      expect(error).toBe(
        `${JSON.stringify(timezone)} is not a named region; pick a place such as "Europe/Berlin", or "UTC"`,
      )

      expect(await readFile(file, 'utf8')).toBe(before)
      expect(await engine.historyEntries(owner)).toEqual(entries)
      expect(await duckdbOf(engine).tables({ table: 'written_by_hand' })).toEqual([])
    })
  }

  test('a body without a timezone is refused by the route', async () => {
    const engine = await openTestEngine()
    const request = caller(serveTestEngine(engine).port!)
    for (const body of [{}, { timezone: 5 }, { timezone: null }]) {
      expect((await request('PUT', '/api/project/timezone', body)).status).toBe(400)
    }
  })
})

describe('project settings and engine maintenance routes', () => {
  test('viewer can read /api/project but is refused PUT /api/project', async () => {
    const engine = await inBerlin()
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const read = await request('GET', '/api/project')
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual({
      timezone: 'Europe/Berlin',
      name: null,
      currency: 'USD',
      weekStart: 'monday',
    })
    expect((await request('PUT', '/api/project', { currency: 'EUR' })).status).toBe(403)
    await expect(engine.setProjectSettings(viewer, { currency: 'EUR' })).rejects.toBeInstanceOf(
      PermissionDenied,
    )
  })

  test('invalid currency, weekStart, or overlong workspace name is refused on PUT /api/project', async () => {
    const engine = await openTestEngine()
    const request = caller(serveTestEngine(engine).port!)
    for (const body of [
      { currency: 'INVALID' },
      { currency: 'ZZZ' },
      { weekStart: 'wednesday' },
      { name: 'a'.repeat(81) },
      { extra: 'nope' },
    ]) {
      expect((await request('PUT', '/api/project', body)).status).toBe(400)
    }
  })

  test('PUT /api/project updates name, currency, and weekStart and shifts weekly buckets to Sunday', async () => {
    const engine = await openTestEngine({ projectTimezone: 'UTC' })
    const weeklyDashboard: DashboardDef = {
      id: 'weekly',
      title: 'Weekly',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'week' }],
      blocks: [
        {
          id: 'w',
          title: 'W',
          type: 'bar',
          x: 'bucket',
          y: 'events',
          sql: "select {{grain: ts}} as bucket, count(*) as events from (values (timestamp '2026-12-06 12:00:00')) t(ts) group by 1",
        },
      ],
    }
    await engine.saveDashboard(owner, weeklyDashboard)
    const mondayView = await engine.dashboard(owner, 'weekly')
    expect(mondayView.widgets[0]!.result!.rows).toEqual([{ bucket: '2026-11-30 00:00:00', events: 1 }])

    const request = caller(serveTestEngine(engine).port!)
    const updated = await request('PUT', '/api/project', {
      name: 'Acme Analytics',
      currency: 'EUR',
      weekStart: 'sunday',
    })
    expect(updated.status).toBe(200)
    expect(((await updated.json()) as { project: unknown }).project).toEqual({
      timezone: 'UTC',
      name: 'Acme Analytics',
      currency: 'EUR',
      weekStart: 'sunday',
    })

    const sundayView = await engine.dashboard(owner, 'weekly')
    expect(sundayView.widgets[0]!.result!.rows).toEqual([{ bucket: '2026-12-06 00:00:00', events: 1 }])
  })

  test('viewer and member are refused storage, compact, and cache-clear routes; admin is allowed', async () => {
    const engine = await inBerlin()
    for (const principal of [viewer, member]) {
      const request = caller(serveTestEngine(engine, 't', anyoneAs(principal)).port!)
      expect((await request('GET', '/api/engine/storage')).status).toBe(403)
      expect((await request('POST', '/api/engine/compact')).status).toBe(403)
      expect((await request('POST', '/api/engine/cache/clear')).status).toBe(403)
    }

    const adminRequest = caller(serveTestEngine(engine, 't', anyoneAs(admin)).port!)
    const storageRes = await adminRequest('GET', '/api/engine/storage')
    expect(storageRes.status).toBe(200)
    expect(await storageRes.json()).toMatchObject({
      widgetCache: { entries: expect.any(Number), bytes: expect.any(Number) },
    })
    expect((await adminRequest('POST', '/api/engine/cache/clear')).status).toBe(200)
    expect((await adminRequest('POST', '/api/engine/compact')).status).toBe(200)
  })
})
