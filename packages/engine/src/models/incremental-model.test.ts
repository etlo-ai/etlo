import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineConnector } from '@etlo/connector-sdk'
import {
  cleanup,
  duckdbOf,
  fingerprints,
  inProcess,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const DEMO_MODELS = new Set(['deals', 'monthly_revenue'])

function stagedNames(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(([name]) => String(name)).filter((name) => !DEMO_MODELS.has(name))
}

function eventsConnector(
  getBatch: () => { records?: Record<string, unknown>[]; deletes?: Record<string, unknown>[] },
  syncMode: 'incremental' | 'snapshot' = 'incremental',
) {
  return defineConnector({
    id: 'analytics',
    name: 'Analytics',
    version: '0.1.0',
    description: 'Test events',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'events',
          primaryKey: ['id'],
          syncMode,
          ...(syncMode === 'incremental' ? { cursorField: 'updated_at' } : {}),
          columns: {
            id: 'BIGINT',
            event_date: 'DATE',
            category: 'VARCHAR',
            amount: 'BIGINT',
            updated_at: 'TIMESTAMP',
          },
        },
      ]
    },
    async *read() {
      const { records = [], deletes = [] } = getBatch()
      if (records.length > 0) yield { type: 'records', records }
      if (deletes.length > 0) {
        yield {
          type: 'records',
          records: deletes.map((row) => ({ ...row, _deleted: true })),
        }
      }
    },
  })
}

describe('partitioned model sidecar parsing', () => {
  test('reads, validates, and persists partitionBy with or without checks in models/<name>.json', async () => {
    const engine = await openTestEngine({ blank: true })
    const ws = workspaceOf(engine)
    await ws.saveModel(
      { name: 'daily_sales', sql: "select date '2026-01-01' as event_date, 10 as total" },
      { partitionBy: 'event_date' },
    )
    const file = await ws.modelFile('daily_sales')
    expect(file?.sidecar).toEqual({ kind: 'valid', checks: [], partitionBy: 'event_date' })

    await ws.saveModel(
      { name: 'daily_sales', sql: "select date '2026-01-01' as event_date, 10 as total" },
      { checks: [{ id: 'nn_date', kind: 'not_null', columns: ['event_date'] }] },
    )
    const afterChecksOnly = await ws.modelFile('daily_sales')
    expect(afterChecksOnly?.sidecar).toEqual({
      kind: 'valid',
      checks: [{ id: 'nn_date', kind: 'not_null', columns: ['event_date'], onFail: 'block' }],
      partitionBy: 'event_date',
    })

    await writeFile(join(ws.root, 'models', 'bad_part.sql'), 'select 1 as id\n')
    await writeFile(join(ws.root, 'models', 'bad_part.json'), JSON.stringify({ partitionBy: '' }))
    const bad = await ws.modelFile('bad_part')
    expect(bad?.sidecar.kind).toBe('unreadable')
  })
})

describe('date-partitioned incremental model rebuilds', () => {
  test('rebuilds only affected partitions on insert, update, delete, and date move, matching full rebuild bit-for-bit', async () => {
    let batch: { records?: Record<string, unknown>[]; deletes?: Record<string, unknown>[] } = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 10, updated_at: '2026-01-01T00:00:00Z' },
        { id: 2, event_date: '2026-01-01', category: 'b', amount: 20, updated_at: '2026-01-01T00:00:00Z' },
        { id: 3, event_date: '2026-01-02', category: 'a', amount: 30, updated_at: '2026-01-02T00:00:00Z' },
        { id: 4, event_date: '2026-01-03', category: 'a', amount: 40, updated_at: '2026-01-03T00:00:00Z' },
      ],
    }
    const engine = await openTestEngine({ ...inProcess([eventsConnector(() => batch)]), blank: true })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    const modelSql = `
      select event_date, category, count(*) as n, sum(amount) as total
      from analytics.events
      group by event_date, category
    `
    await workspaceOf(engine).saveModel({ name: 'daily_sales', sql: modelSql }, { partitionBy: 'event_date' })

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(stagedNames(fullSpy)).toEqual(['daily_sales'])
    expect(incSpy).toHaveBeenCalledTimes(0)
    fullSpy.mockClear()
    incSpy.mockClear()

    batch = {
      records: [
        { id: 3, event_date: '2026-01-02', category: 'a', amount: 35, updated_at: '2026-01-04T00:00:00Z' },
        { id: 5, event_date: '2026-01-02', category: 'b', amount: 15, updated_at: '2026-01-04T00:00:00Z' },
      ],
      deletes: [{ id: 4 }],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(stagedNames(fullSpy)).toEqual([])
    expect(incSpy).toHaveBeenCalledTimes(1)
    expect(incSpy.mock.calls[0]![2]).toContain('2026-01-02')
    expect(incSpy.mock.calls[0]![2]).toContain('2026-01-03')
    expect(incSpy.mock.calls[0]![2]).not.toContain('2026-01-01')

    const expectedAfterFirst = await engine.query(
      owner,
      `select event_date, category, count(*) as n, sum(amount) as total from analytics.events group by 1, 2 order by 1, 2`,
    )
    const actualAfterFirst = await engine.query(
      owner,
      'select * from models.daily_sales order by event_date, category',
    )
    expect(actualAfterFirst.rows).toEqual(expectedAfterFirst.rows)

    const fp1 = await fingerprints(engine, 'models', 'daily_sales')
    expect(fp1.recorded).toBe(fp1.current)

    fullSpy.mockClear()
    incSpy.mockClear()
    batch = {
      records: [
        { id: 2, event_date: '2026-01-04', category: 'b', amount: 25, updated_at: '2026-01-05T00:00:00Z' },
      ],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(stagedNames(fullSpy)).toEqual([])
    expect(incSpy).toHaveBeenCalledTimes(1)
    expect(incSpy.mock.calls[0]![2]).toContain('2026-01-01')
    expect(incSpy.mock.calls[0]![2]).toContain('2026-01-04')

    const expectedAfterMove = await engine.query(
      owner,
      `select event_date, category, count(*) as n, sum(amount) as total from analytics.events group by 1, 2 order by 1, 2`,
    )
    const actualAfterMove = await engine.query(
      owner,
      'select * from models.daily_sales order by event_date, category',
    )
    expect(actualAfterMove.rows).toEqual(expectedAfterMove.rows)

    const fp2 = await fingerprints(engine, 'models', 'daily_sales')
    expect(fp2.recorded).toBe(fp2.current)
  })

  test('falls back to a full rebuild when SQL, timezone, sidecar, or upstream overwrite changes', async () => {
    let batch: { records?: Record<string, unknown>[] } = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 10, updated_at: '2026-01-01T00:00:00Z' },
        { id: 2, event_date: '2026-01-02', category: 'a', amount: 20, updated_at: '2026-01-02T00:00:00Z' },
      ],
    }
    const engine = await openTestEngine({ ...inProcess([eventsConnector(() => batch)]), blank: true })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    const sqlV1 = 'select event_date, sum(amount) as total from analytics.events group by event_date'
    await workspaceOf(engine).saveModel({ name: 'daily_totals', sql: sqlV1 }, { partitionBy: 'event_date' })
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    await workspaceOf(engine).saveModel(
      {
        name: 'daily_totals',
        sql: 'select event_date, sum(amount) * 2 as total from analytics.events group by event_date',
      },
      { partitionBy: 'event_date' },
    )
    await engine.refresh()
    expect(stagedNames(fullSpy)).toEqual(['daily_totals'])
    expect(incSpy).toHaveBeenCalledTimes(0)
    fullSpy.mockClear()

    await engine.setProjectTimezone(owner, 'America/New_York')
    expect(stagedNames(fullSpy)).toEqual(['daily_totals'])
    expect(incSpy).toHaveBeenCalledTimes(0)
    fullSpy.mockClear()

    await workspaceOf(engine).saveModel(
      {
        name: 'daily_totals',
        sql: 'select event_date, sum(amount) * 2 as total from analytics.events group by event_date',
      },
      {
        partitionBy: 'event_date',
        checks: [{ id: 'nn', kind: 'not_null', columns: ['total'] }],
      },
    )
    await engine.refresh()
    expect(stagedNames(fullSpy)).toEqual(['daily_totals'])
    expect(incSpy).toHaveBeenCalledTimes(0)
    fullSpy.mockClear()

    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
      streams: { events: { mode: 'overwrite' } },
    })
    batch = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 100, updated_at: '2026-01-03T00:00:00Z' },
      ],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(stagedNames(fullSpy)).toEqual(['daily_totals'])
    expect(incSpy).toHaveBeenCalledTimes(0)
    expect((await engine.query(owner, 'select * from models.daily_totals')).rows).toEqual([
      { event_date: '2026-01-01', total: 200 },
    ])
  })

  test('falls back to a full rebuild for window functions and month-truncated partition columns', async () => {
    let batch: { records?: Record<string, unknown>[] } = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 10, updated_at: '2026-01-01T00:00:00Z' },
        { id: 2, event_date: '2026-01-02', category: 'a', amount: 20, updated_at: '2026-01-02T00:00:00Z' },
      ],
    }
    const engine = await openTestEngine({ ...inProcess([eventsConnector(() => batch)]), blank: true })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'running',
        sql: 'select event_date, sum(amount) over (order by event_date) as running_total from analytics.events',
      },
      { partitionBy: 'event_date' },
    )
    await workspaceOf(engine).saveModel(
      {
        name: 'monthly',
        sql: "select date_trunc('month', event_date)::date as event_month, sum(amount) as total from analytics.events group by 1",
      },
      { partitionBy: 'event_month' },
    )
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    batch = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 50, updated_at: '2026-01-03T00:00:00Z' },
      ],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(incSpy).toHaveBeenCalledTimes(0)
    expect(stagedNames(fullSpy).sort()).toEqual(['monthly', 'running'])
    expect((await engine.query(owner, 'select * from models.running order by event_date')).rows).toEqual([
      { event_date: '2026-01-01', running_total: 50 },
      { event_date: '2026-01-02', running_total: 70 },
    ])
    expect((await engine.query(owner, 'select * from models.monthly')).rows).toEqual([
      { event_month: '2026-01-01', total: 70 },
    ])
  })

  test('gates incremental publishing with blocking model checks and keeps the live table intact when a check fails', async () => {
    let batch: { records?: Record<string, unknown>[] } = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 10, updated_at: '2026-01-01T00:00:00Z' },
        { id: 2, event_date: '2026-01-02', category: 'b', amount: 20, updated_at: '2026-01-02T00:00:00Z' },
      ],
    }
    const engine = await openTestEngine({ ...inProcess([eventsConnector(() => batch)]), blank: true })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'clean_events',
        sql: 'select id, event_date, category, amount from analytics.events',
      },
      {
        partitionBy: 'event_date',
        checks: [
          { id: 'unique_category', kind: 'unique', columns: ['category'], onFail: 'block' },
          {
            id: 'positive_amount',
            kind: 'sql',
            sql: 'select id, amount from {{this}} where amount < 0',
            onFail: 'block',
          },
        ],
      },
    )
    await workspaceOf(engine).saveModel({
      name: 'grand_total',
      sql: 'select sum(amount) as total from models.clean_events',
    })

    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect((await engine.query(owner, 'select total from models.grand_total')).rows).toEqual([{ total: 30 }])
    const revBefore = (await engine['revisions'].all()).get('models.clean_events')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    batch = {
      records: [
        { id: 3, event_date: '2026-01-03', category: 'a', amount: -5, updated_at: '2026-01-03T00:00:00Z' },
      ],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(incSpy).toHaveBeenCalledTimes(1)
    expect(stagedNames(fullSpy)).toEqual([])

    const detail = await engine.modelChecks(owner, 'clean_events')
    expect(detail.status).toBe('blocked')
    expect(detail.heldLive).toBe(true)
    expect(detail.checks).toMatchObject([
      { id: 'unique_category', status: 'failed', offendingCount: 1 },
      { id: 'positive_amount', status: 'failed', offendingCount: 1 },
    ])
    expect((await engine['revisions'].all()).get('models.clean_events')).toBe(revBefore)
    expect(
      (await engine.query(owner, 'select id, amount from models.clean_events order by id')).rows,
    ).toEqual([
      { id: 1, amount: 10 },
      { id: 2, amount: 20 },
    ])
    expect((await engine.query(owner, 'select total from models.grand_total')).rows).toEqual([{ total: 30 }])
    await expect(engine.query(owner, 'select * from models.__stage_clean_events')).rejects.toThrow()
    await expect(engine.query(owner, 'select * from models.__stage_clean_events__part')).rejects.toThrow()

    batch = {
      records: [
        { id: 3, event_date: '2026-01-03', category: 'c', amount: 50, updated_at: '2026-01-04T00:00:00Z' },
      ],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect((await engine.modelChecks(owner, 'clean_events')).status).toBe('passing')
    expect((await engine.query(owner, 'select total from models.grand_total')).rows).toEqual([{ total: 80 }])
  })

  test('propagates incremental partitions across chained partitioned models and supports timestamp partition columns', async () => {
    let batch: { records?: Record<string, unknown>[] } = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 10, updated_at: '2026-01-01T12:00:00Z' },
        { id: 2, event_date: '2026-01-02', category: 'a', amount: 20, updated_at: '2026-01-02T12:00:00Z' },
      ],
    }
    const engine = await openTestEngine({ ...inProcess([eventsConnector(() => batch)]), blank: true })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      { name: 'clean_events', sql: 'select id, event_date, amount, updated_at from analytics.events' },
      { partitionBy: 'event_date' },
    )
    await workspaceOf(engine).saveModel(
      {
        name: 'daily_summary',
        sql: 'select event_date, sum(amount) as total from models.clean_events group by event_date',
      },
      { partitionBy: 'event_date' },
    )
    await workspaceOf(engine).saveModel(
      {
        name: 'ts_events',
        sql: 'select id, updated_at, amount from analytics.events',
      },
      { partitionBy: 'updated_at' },
    )

    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    batch = {
      records: [
        { id: 3, event_date: '2026-01-02', category: 'a', amount: 50, updated_at: '2026-01-02T18:00:00Z' },
      ],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(stagedNames(fullSpy)).toEqual([])
    expect(stagedNames(incSpy).sort()).toEqual(['clean_events', 'daily_summary', 'ts_events'])
    const tsCall = incSpy.mock.calls.find(([name]) => name === 'ts_events')
    expect(tsCall?.[2]).toContain("timestamp '2026-01-02 00:00:00'")
    expect(tsCall?.[2]).toContain("timestamp '2026-01-03 00:00:00'")

    expect(
      (await engine.query(owner, 'select * from models.daily_summary order by event_date')).rows,
    ).toEqual([
      { event_date: '2026-01-01', total: 10 },
      { event_date: '2026-01-02', total: 70 },
    ])
    expect((await engine.query(owner, 'select count(*) as n from models.ts_events')).rows).toEqual([{ n: 3 }])
  })

  test('refreshes partitioned model incrementally when ordering by a COUNT(*) alias', async () => {
    let batch: { records?: Record<string, unknown>[] } = {
      records: [
        { id: 1, event_date: '2026-01-01', category: 'a', amount: 10, updated_at: '2026-01-01T12:00:00Z' },
        { id: 2, event_date: '2026-01-02', category: 'a', amount: 20, updated_at: '2026-01-02T12:00:00Z' },
      ],
    }
    const engine = await openTestEngine({ ...inProcess([eventsConnector(() => batch)]), blank: true })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'daily_counts',
        sql: `
          select event_date, count(*) as orders, sum(amount) as total
          from analytics.events
          group by event_date
          order by orders desc
        `,
      },
      { partitionBy: 'event_date' },
    )

    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    batch = {
      records: [
        { id: 3, event_date: '2026-01-02', category: 'a', amount: 30, updated_at: '2026-01-02T18:00:00Z' },
      ],
    }
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(stagedNames(fullSpy)).toEqual([])
    expect(stagedNames(incSpy)).toEqual(['daily_counts'])
    expect(
      (
        await engine.query(
          owner,
          'select event_date, orders, total from models.daily_counts order by event_date',
        )
      ).rows,
    ).toEqual([
      { event_date: '2026-01-01', orders: 1, total: 10 },
      { event_date: '2026-01-02', orders: 2, total: 50 },
    ])
  })
})
