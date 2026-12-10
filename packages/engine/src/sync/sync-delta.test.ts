import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { defineConnector } from '@etlo/connector-sdk'
import {
  cleanup,
  duckdbOf,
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

function ordersConnector(getRows: () => Record<string, unknown>[]) {
  return defineConnector({
    id: 'shop',
    name: 'Shop',
    version: '0.1.0',
    description: 'Test shop',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'orders',
          primaryKey: ['id'],
          syncMode: 'incremental' as const,
          cursorField: 'updated_at',
          columns: {
            id: 'VARCHAR',
            amount: 'BIGINT',
            notes: 'VARCHAR',
            updated_at: 'TIMESTAMP',
          },
        },
      ]
    },
    async *read() {
      yield { type: 'records', records: getRows() }
    },
  })
}

describe('merge sync delta column diffs', () => {
  test('reports payload changes on already-deleted rows in deletes: mark mode and rebuilds models reading them', async () => {
    let rows: Record<string, unknown>[] = [
      { id: '1', amount: 100, notes: 'initial', updated_at: '2026-01-01T00:00:00Z', _deleted: true },
    ]
    const engine = await openTestEngine(inProcess([ordersConnector(() => rows)]))
    await workspaceOf(engine).saveSource({
      id: 'shop',
      name: 'Shop',
      connector: 'shop',
      config: {},
      streams: { orders: { mode: 'merge', deletes: 'mark' } },
    })
    await workspaceOf(engine).saveModel({
      name: 'all_amounts',
      sql: 'select id, amount from shop.orders',
    })
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect((await engine.query(owner, 'select id, amount from models.all_amounts')).rows).toEqual([
      { id: '1', amount: 100 },
    ])

    const stageSpy = spyOn(duckdbOf(engine), 'stageModel')
    onCleanup(() => stageSpy.mockRestore())

    rows = [{ id: '1', amount: 250, updated_at: '2026-01-02T00:00:00Z', _deleted: true }]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual(['all_amounts'])
    expect((await engine.query(owner, 'select id, amount from models.all_amounts')).rows).toEqual([
      { id: '1', amount: 250 },
    ])
    stageSpy.mockClear()

    rows = [{ id: '1', _deleted: true }]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual([])

    rows = [
      { id: '1', amount: 400, updated_at: '2026-01-03T00:00:00Z', _deleted: true },
      { id: '1', _deleted: true },
    ]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual(['all_amounts'])
    expect((await engine.query(owner, 'select id, amount from models.all_amounts')).rows).toEqual([
      { id: '1', amount: 400 },
    ])
  })

  test('reports _synced_at in merge changedColumns and rebuilds models reading _synced_at while skipping unread models', async () => {
    let rows: Record<string, unknown>[] = [
      { id: '1', amount: 100, notes: 'v1', updated_at: '2026-01-01T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([ordersConnector(() => rows)]))
    await workspaceOf(engine).saveSource({
      id: 'shop',
      name: 'Shop',
      connector: 'shop',
      config: {},
    })
    await workspaceOf(engine).saveModel({
      name: 'amounts',
      sql: 'select id, amount from shop.orders',
    })
    await workspaceOf(engine).saveModel({
      name: 'sync_times',
      sql: 'select id, _synced_at from shop.orders',
    })
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    const firstSyncedAt = (await engine.query(owner, 'select _synced_at from models.sync_times')).rows[0]!
      ._synced_at

    const stageSpy = spyOn(duckdbOf(engine), 'stageModel')
    onCleanup(() => stageSpy.mockRestore())

    rows = [{ id: '1', amount: 100, notes: 'v2', updated_at: '2026-01-02T00:00:00Z' }]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual(['sync_times'])
    const latestFromTable = (await engine.query(owner, 'select _synced_at from shop.orders')).rows[0]!
      ._synced_at
    const latestFromModel = (await engine.query(owner, 'select _synced_at from models.sync_times')).rows[0]!
      ._synced_at
    expect(latestFromModel).toBe(latestFromTable)
    expect(latestFromModel).not.toBe(firstSyncedAt)
  })

  test('mark-mode live update clearing a date to null followed by a key-only tombstone forces a full rebuild of partitioned models', async () => {
    let rows: Record<string, unknown>[] = [
      { id: '1', amount: 100, notes: 'v1', updated_at: '2026-01-01T00:00:00Z' },
      { id: '2', amount: 200, notes: 'v1', updated_at: '2026-01-02T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([ordersConnector(() => rows)]))
    await workspaceOf(engine).saveSource({
      id: 'shop',
      name: 'Shop',
      connector: 'shop',
      config: {},
      deletes: 'mark',
    })
    await workspaceOf(engine).saveModel(
      {
        name: 'all_with_dates',
        sql: 'select id, amount, updated_at, _deleted from shop.orders',
      },
      { partitionBy: 'updated_at' },
    )
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')

    const db = duckdbOf(engine)
    const fullSpy = spyOn(db, 'stageModel')
    const incSpy = spyOn(db, 'stageIncrementalModel')
    onCleanup(() => {
      fullSpy.mockRestore()
      incSpy.mockRestore()
    })

    rows = [
      { id: '1', amount: 150, notes: 'cleared', updated_at: null },
      { id: '1', _deleted: true },
    ]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(incSpy).toHaveBeenCalledTimes(0)
    expect(stagedNames(fullSpy)).toEqual(['all_with_dates'])
    expect(
      (
        await engine.query(
          owner,
          'select id, amount, updated_at, _deleted from models.all_with_dates order by id',
        )
      ).rows,
    ).toEqual([
      { id: '1', amount: 150, updated_at: null, _deleted: true },
      { id: '2', amount: 200, updated_at: '2026-01-02 00:00:00', _deleted: false },
    ])
  })
})
