import { parseTimezone, UTC } from '@etlo/calendar'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { defineConnector } from '@etlo/connector-sdk'
import {
  cleanup,
  duckdbOf,
  inProcess,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { planIncrementalBuild } from './incremental-model.ts'
import { modelDefinitionKey } from './model-ordering.ts'

afterEach(cleanup)

function timestampEventsConnector(getBatch: () => Record<string, unknown>[]) {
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
          syncMode: 'incremental',
          cursorField: 'updated_at',
          columns: { id: 'BIGINT', amount: 'BIGINT', updated_at: 'TIMESTAMP' },
        },
      ]
    },
    async *read() {
      yield { type: 'records', records: getBatch() }
    },
  })
}

describe('incremental model planning edge cases', () => {
  test('refreshes disjoint touched timestamp ranges with OR predicates without dropping later ranges', async () => {
    let batch: Record<string, unknown>[] = [
      { id: 1, amount: 10, updated_at: '2026-01-01T12:00:00Z' },
      { id: 2, amount: 20, updated_at: '2026-01-03T12:00:00Z' },
      { id: 3, amount: 30, updated_at: '2026-01-05T12:00:00Z' },
    ]
    const engine = await openTestEngine({
      ...inProcess([timestampEventsConnector(() => batch)]),
      blank: true,
    })
    await workspaceOf(engine).saveSource({
      id: 'analytics',
      name: 'Analytics',
      connector: 'analytics',
      config: {},
    })
    await workspaceOf(engine).saveModel(
      { name: 'ts_disjoint', sql: 'select id, updated_at, amount from analytics.events' },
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

    batch = [
      { id: 4, amount: 15, updated_at: '2026-01-01T18:00:00Z' },
      { id: 5, amount: 35, updated_at: '2026-01-05T18:00:00Z' },
    ]
    expect((await engine.sync(owner, 'analytics')).status).toBe('succeeded')
    expect(fullSpy).toHaveBeenCalledTimes(0)
    expect(incSpy).toHaveBeenCalledTimes(1)

    const whereSql = String(incSpy.mock.calls[0]?.[2] ?? '')
    expect(whereSql).toContain(' or ')
    expect(whereSql).toContain("timestamp '2026-01-01 00:00:00'")
    expect(whereSql).toContain("timestamp '2026-01-05 00:00:00'")

    expect((await engine.query(owner, 'select id, amount from models.ts_disjoint order by id')).rows).toEqual(
      [
        { id: 1, amount: 10 },
        { id: 2, amount: 20 },
        { id: 3, amount: 30 },
        { id: 4, amount: 15 },
        { id: 5, amount: 35 },
      ],
    )
  })

  test('falls back to full when any multi-dependency touch has kind "all", and pads timestamp touches in non-UTC timezones without local_time()', async () => {
    const engine = await openTestEngine({ blank: true, allowInconsistentState: true })
    const db = duckdbOf(engine)
    const meta = metaOf(engine)
    await db.write(async (conn) => {
      await conn.run(`
        create schema src;
        create table src.a (id bigint, ts timestamp);
        create table src.b (id bigint, ts timestamp);
        create table models.union_ts (id bigint, ts timestamp);
        create table models.single_ts (id bigint, ts timestamp);
      `)
    })

    const tables = await db.tables({ bookkeeping: true })
    const tablesByKey = new Map(tables.map((t) => [`${t.schema}.${t.table}`.toLowerCase(), t]))
    const tableColumns = new Map(
      tables.map((t) => [`${t.schema}.${t.table}`.toLowerCase(), t.columns.map((c) => c.name)]),
    )

    meta.tables.recordTable('src.a', 'fp-a1', 1, [])
    meta.tables.recordTable('src.b', 'fp-b1', 1, [])
    meta.tables.recordTable('src.a', 'fp-a2', 2, [], {
      kind: 'incremental',
      changedColumns: 'all',
      partitions: { ts: { kind: 'dates', dateType: 'timestamp', dates: ['2026-01-02'] } },
    })
    meta.tables.recordTable('src.b', 'fp-b2', 2, [], {
      kind: 'incremental',
      changedColumns: 'all',
      partitions: { ts: { kind: 'all' } },
    })

    const unionModel = {
      name: 'union_ts',
      sql: 'select id, ts from src.a union all select id, ts from src.b',
      sidecar: { kind: 'valid' as const, partitionBy: 'ts', checks: [] },
    }
    const unionDefKey = modelDefinitionKey(unionModel, UTC)
    const multiPlan = await planIncrementalBuild({
      db,
      model: unionModel,
      dependencies: ['src.a', 'src.b'],
      definitionKey: unionDefKey,
      revisions: new Map([
        ['src.a', 2],
        ['src.b', 2],
      ]),
      savedState: {
        model: 'union_ts',
        definitionKey: unionDefKey,
        depRevisions: { 'src.a': 1, 'src.b': 1 },
        columnDigests: {},
      },
      tables: meta.tables,
      tablesByKey,
      tableColumns,
      modelReads: { kind: 'all-columns' },
      timezone: UTC,
    })
    expect(multiPlan).toEqual({ kind: 'full' })

    const singleModel = {
      name: 'single_ts',
      sql: 'select id, ts from src.a',
      sidecar: { kind: 'valid' as const, partitionBy: 'ts', checks: [] },
    }
    const utcDefKey = modelDefinitionKey(singleModel, UTC)
    const utcPlan = await planIncrementalBuild({
      db,
      model: singleModel,
      dependencies: ['src.a'],
      definitionKey: utcDefKey,
      revisions: new Map([['src.a', 2]]),
      savedState: {
        model: 'single_ts',
        definitionKey: utcDefKey,
        depRevisions: { 'src.a': 1 },
        columnDigests: {},
      },
      tables: meta.tables,
      tablesByKey,
      tableColumns,
      modelReads: { kind: 'all-columns' },
      timezone: UTC,
    })
    expect(utcPlan).toMatchObject({ kind: 'incremental', dates: ['2026-01-02'] })

    const ny = parseTimezone('America/New_York')!
    const nyDefKey = modelDefinitionKey(singleModel, ny)
    const nyPlan = await planIncrementalBuild({
      db,
      model: singleModel,
      dependencies: ['src.a'],
      definitionKey: nyDefKey,
      revisions: new Map([['src.a', 2]]),
      savedState: {
        model: 'single_ts',
        definitionKey: nyDefKey,
        depRevisions: { 'src.a': 1 },
        columnDigests: {},
      },
      tables: meta.tables,
      tablesByKey,
      tableColumns,
      modelReads: { kind: 'all-columns' },
      timezone: ny,
    })
    expect(nyPlan).toMatchObject({
      kind: 'incremental',
      dates: ['2026-01-01', '2026-01-02', '2026-01-03'],
    })
  })
})
