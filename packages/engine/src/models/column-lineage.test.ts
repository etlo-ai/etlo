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
import { extractModelColumnReads } from './column-lineage.ts'

afterEach(cleanup)

const DEMO_MODELS = new Set(['deals', 'monthly_revenue'])

function stagedNames(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(([name]) => String(name)).filter((name) => !DEMO_MODELS.has(name))
}

function ordersConnector(
  getRows: () => Record<string, unknown>[],
  syncMode: 'incremental' | 'snapshot' = 'incremental',
) {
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
          syncMode,
          ...(syncMode === 'incremental' ? { cursorField: 'updated_at' } : {}),
          columns: {
            id: 'VARCHAR',
            amount: 'BIGINT',
            status: 'VARCHAR',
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

describe('extractModelColumnReads', () => {
  test('extracts exact columns across qualified refs, aliases, CTEs, JOINs, and SQL checks', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const tableColumns = new Map<string, readonly string[]>([
      ['shop.orders', ['id', 'customer_id', 'amount', 'status', 'notes']],
      ['shop.customers', ['id', 'name', 'tier', 'internal_memo']],
    ])

    const cteReads = await extractModelColumnReads(
      db,
      {
        name: 'enriched',
        sql: `
          with active_orders as (
            select o.id, o.customer_id, o.amount
            from shop.orders o
            where o.status = 'open'
          )
          select a.id, a.amount, c.name
          from active_orders a
          join shop.customers c on a.customer_id = c.id
        `,
        sidecar: {
          kind: 'valid',
          checks: [
            {
              id: 'tier_check',
              kind: 'sql',
              sql: "select t.id from {{this}} t join shop.customers c on t.name = c.name where c.tier = 'blocked'",
              onFail: 'block',
            },
          ],
        },
      },
      ['shop.customers', 'shop.orders'],
      tableColumns,
    )

    expect(cteReads.kind).toBe('columns')
    if (cteReads.kind !== 'columns') return
    expect([...(cteReads.byTable.get('shop.orders') ?? [])].sort()).toEqual([
      'amount',
      'customer_id',
      'id',
      'status',
    ])
    expect([...(cteReads.byTable.get('shop.customers') ?? [])].sort()).toEqual(['id', 'name', 'tier'])
  })

  test('resolves COUNT(*) aliases, CTE literal columns, and lateral SELECT aliases without falling back to all-columns', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const tableColumns = new Map<string, readonly string[]>([
      ['shop.orders', ['id', 'customer_id', 'amount', 'status', 'notes']],
    ])

    const countOrderBy = await extractModelColumnReads(
      db,
      {
        name: 'by_status',
        sql: 'select status, count(*) as orders, sum(amount) as revenue from shop.orders group by status order by orders desc',
        sidecar: { kind: 'none' },
      },
      ['shop.orders'],
      tableColumns,
    )
    expect(countOrderBy.kind).toBe('columns')
    if (countOrderBy.kind === 'columns') {
      expect([...(countOrderBy.byTable.get('shop.orders') ?? [])].sort()).toEqual(['amount', 'status'])
    }

    const cteLiterals = await extractModelColumnReads(
      db,
      {
        name: 'waterfall',
        sql: `
          with steps as (
            select 1 as n, 'Open' as step, sum(amount) as total from shop.orders where status = 'open'
          )
          select step, total from steps order by n
        `,
        sidecar: { kind: 'none' },
      },
      ['shop.orders'],
      tableColumns,
    )
    expect(cteLiterals.kind).toBe('columns')
    if (cteLiterals.kind === 'columns') {
      expect([...(cteLiterals.byTable.get('shop.orders') ?? [])].sort()).toEqual(['amount', 'status'])
    }

    const lateral = await extractModelColumnReads(
      db,
      {
        name: 'doubled',
        sql: 'select id, amount * 2 as doubled, doubled + 1 as plus_one from shop.orders',
        sidecar: { kind: 'none' },
      },
      ['shop.orders'],
      tableColumns,
    )
    expect(lateral.kind).toBe('columns')
    if (lateral.kind === 'columns') {
      expect([...(lateral.byTable.get('shop.orders') ?? [])].sort()).toEqual(['amount', 'id'])
    }

    const jsonAndLambdaAlias = await extractModelColumnReads(
      db,
      {
        name: 'json_and_lambda',
        sql: "select notes -> 's' as note_s, list_transform([0], lambda o: o.amount) as amounts from shop.orders o",
        sidecar: { kind: 'none' },
      },
      ['shop.orders'],
      tableColumns,
    )
    expect(jsonAndLambdaAlias.kind).toBe('columns')
    if (jsonAndLambdaAlias.kind === 'columns') {
      expect([...(jsonAndLambdaAlias.byTable.get('shop.orders') ?? [])].sort()).toEqual(['amount', 'notes'])
    }
  })

  test('falls back conservatively to all-columns on SELECT *, table.*, COLUMNS(), NATURAL JOIN, or dynamic queries', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const tableColumns = new Map<string, readonly string[]>([
      ['shop.orders', ['id', 'amount', 'notes']],
      ['shop.customers', ['id', 'name']],
    ])

    const conservativeQueries = [
      'select * from shop.orders',
      'select o.* from shop.orders o',
      "select columns('a.*') from shop.orders",
      'select id from shop.orders natural join shop.customers',
      "select * from query_table('shop.orders')",
      'select id from shop.orders using sample 10%',
    ]

    for (const sql of conservativeQueries) {
      const reads = await extractModelColumnReads(
        db,
        { name: 'm', sql, sidecar: { kind: 'none' } },
        ['shop.orders'],
        tableColumns,
      )
      expect(reads).toEqual({ kind: 'all-columns' })
    }
  })
})

describe('skipping model rebuilds when only unread columns change', () => {
  test('skips rebuilding when a merge sync updates only an unread column, and rebuilds when a read column changes', async () => {
    let rows: Record<string, unknown>[] = [
      { id: '1', amount: 100, status: 'open', notes: 'initial', updated_at: '2026-01-01T00:00:00Z' },
      { id: '2', amount: 200, status: 'open', notes: 'initial', updated_at: '2026-01-01T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([ordersConnector(() => rows, 'incremental')]))
    await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'shop', config: {} })
    await workspaceOf(engine).saveModel({
      name: 'revenue',
      sql: 'select id, amount from shop.orders',
    })
    await workspaceOf(engine).saveModel({
      name: 'all_orders',
      sql: 'select * from shop.orders',
    })

    const stageSpy = spyOn(duckdbOf(engine), 'stageModel')
    onCleanup(() => stageSpy.mockRestore())

    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy).sort()).toEqual(['all_orders', 'revenue'])
    stageSpy.mockClear()

    rows = [
      { id: '1', amount: 100, status: 'open', notes: 'changed note', updated_at: '2026-01-02T00:00:00Z' },
    ]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual(['all_orders'])
    stageSpy.mockClear()

    rows = [
      { id: '1', amount: 150, status: 'open', notes: 'changed note', updated_at: '2026-01-03T00:00:00Z' },
    ]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy).sort()).toEqual(['all_orders', 'revenue'])
    expect((await engine.query(owner, 'select sum(amount) as total from models.revenue')).rows).toEqual([
      { total: 350 },
    ])
  })

  test('rebuilds when rows are inserted, deleted, or when two rows swap read column values', async () => {
    let rows: Record<string, unknown>[] = [
      { id: '1', amount: 100, status: 'open', notes: 'a', updated_at: '2026-01-01T00:00:00Z' },
      { id: '2', amount: 200, status: 'open', notes: 'b', updated_at: '2026-01-01T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([ordersConnector(() => rows, 'snapshot')]))
    await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'shop', config: {} })
    await workspaceOf(engine).saveModel({
      name: 'order_amounts',
      sql: 'select id, amount from shop.orders',
    })

    const stageSpy = spyOn(duckdbOf(engine), 'stageModel')
    onCleanup(() => stageSpy.mockRestore())

    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual(['order_amounts'])
    stageSpy.mockClear()

    rows = [
      { id: '1', amount: 100, status: 'open', notes: 'a2', updated_at: '2026-01-01T00:00:00Z' },
      { id: '2', amount: 200, status: 'open', notes: 'b2', updated_at: '2026-01-01T00:00:00Z' },
    ]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual([])

    rows = [
      { id: '1', amount: 200, status: 'open', notes: 'a2', updated_at: '2026-01-01T00:00:00Z' },
      { id: '2', amount: 100, status: 'open', notes: 'b2', updated_at: '2026-01-01T00:00:00Z' },
    ]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(stagedNames(stageSpy)).toEqual(['order_amounts'])
    expect(
      (await engine.query(owner, 'select id, amount from models.order_amounts order by id')).rows,
    ).toEqual([
      { id: '1', amount: 200 },
      { id: '2', amount: 100 },
    ])
  })

  test('skips downstream model when direct SQL update or upstream model changes only an unread column, and rebuilds when a SQL check column changes', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'base', "select 1 as id, 100 as amount, 'ok' as status, 'v1' as notes")
    await engine.saveModel(owner, 'summary', 'select id, amount from models.base')
    await engine.saveModel(owner, 'checked_summary', 'select id, amount from models.base', {
      checks: [
        {
          id: 'status_ok',
          kind: 'sql',
          sql: "select t.id from {{this}} t join models.base b on t.id = b.id where b.status <> 'ok'",
          onFail: 'block',
        },
      ],
    })

    const stageSpy = spyOn(duckdbOf(engine), 'stageModel')
    onCleanup(() => stageSpy.mockRestore())

    await engine.saveModel(owner, 'base', "select 1 as id, 100 as amount, 'ok' as status, 'v2' as notes")
    expect(stagedNames(stageSpy)).toEqual(['base'])
    stageSpy.mockClear()

    await expect(
      engine.saveModel(owner, 'base', "select 1 as id, 100 as amount, 'bad' as status, 'v2' as notes"),
    ).resolves.toBeDefined()
    expect(stagedNames(stageSpy)).toContain('checked_summary')
    expect(stagedNames(stageSpy)).not.toContain('summary')
    expect((await engine.modelChecks(owner, 'checked_summary')).status).toBe('blocked')
  })

  test('does not skip rebuilding when an overwrite commits after staging read V1 and before build state is saved', async () => {
    const rows: Record<string, unknown>[] = [
      { id: '1', amount: 100, status: 'open', notes: 'v1', updated_at: '2026-01-01T00:00:00Z' },
    ]
    const engine = await openTestEngine(inProcess([ordersConnector(() => rows, 'snapshot')]))
    await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'shop', config: {} })
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')

    await workspaceOf(engine).saveModel({
      name: 'revenue_a',
      sql: 'select id, amount from shop.orders',
    })

    const db = duckdbOf(engine)
    const origPublish = db.publishStagedModel.bind(db)
    let injectedA = false
    const publishSpy = spyOn(db, 'publishStagedModel').mockImplementation(async (name) => {
      await origPublish(name)
      if (name === 'revenue_a' && !injectedA) {
        injectedA = true
        await db.write((conn) => conn.run("update shop.orders set amount = 999 where id = '1'"))
        await engine['revisions'].check('shop', 'orders')
      }
    })
    onCleanup(() => publishSpy.mockRestore())

    await engine.refresh()
    expect((await engine.query(owner, 'select amount from models.revenue_a')).rows).toEqual([{ amount: 100 }])

    await engine.refresh()
    expect((await engine.query(owner, 'select amount from models.revenue_a')).rows).toEqual([{ amount: 999 }])

    await workspaceOf(engine).saveModel({
      name: 'revenue_b',
      sql: 'select id, amount from shop.orders',
    })
    let injectedB = false
    publishSpy.mockImplementation(async (name) => {
      await origPublish(name)
      if (name === 'revenue_b' && !injectedB) {
        injectedB = true
        await db.write((conn) => conn.run("update shop.orders set amount = 777 where id = '1'"))
      }
    })

    await engine.refresh()
    expect((await engine.query(owner, 'select amount from models.revenue_b')).rows).toEqual([{ amount: 999 }])

    await engine['revisions'].check('shop', 'orders')
    await engine.refresh()
    expect((await engine.query(owner, 'select amount from models.revenue_b')).rows).toEqual([{ amount: 777 }])
  })
})
