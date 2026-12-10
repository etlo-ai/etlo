import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { UnconfirmedReaders } from '../shared/readers.ts'
import type { Engine } from '../engine.ts'
import {
  cleanup,
  closeTestEngine,
  duckdbOf,
  historyOf,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

async function writeModelOnDisk(engine: Engine, name: string, sql: string, checks?: unknown) {
  const dir = join(workspaceOf(engine).root, 'models')
  await writeFile(join(dir, `${name}.sql`), `${sql}\n`)
  if (checks !== undefined) {
    const body = typeof checks === 'string' ? checks : JSON.stringify({ checks }, null, 2)
    await writeFile(join(dir, `${name}.json`), body)
  }
}

describe('same-schema model staging', () => {
  test('stages into models.__stage_<name>, hides staged tables from listings and revisions, swaps atomically, and sweeps leftovers on startup', async () => {
    const engine = await openTestEngine({ blank: true, inMemory: false, allowInconsistentState: true })
    const db = duckdbOf(engine)
    await engine.saveModel(owner, 'items', 'select 1 as id')

    await db.stageModel('items', 'select 2 as id')
    expect((await engine.query(owner, 'select id from models.items')).rows).toEqual([{ id: 1 }])
    expect((await db.tables()).map((t) => `${t.schema}.${t.table}`)).toEqual(['models.items'])
    expect([...(await engine['revisions'].all()).keys()]).not.toContain('models.__stage_items')
    await expect(engine['revisions'].check('models', '__stage_items')).rejects.toThrow('__stage_')

    await db.publishStagedModel('items')
    expect((await engine.query(owner, 'select id from models.items')).rows).toEqual([{ id: 2 }])
    await expect(engine.query(owner, 'select * from models.__stage_items')).rejects.toThrow()

    await db.stageModel('orphan', 'select 99 as id')
    const { root } = workspaceOf(engine)
    await closeTestEngine(engine)

    const reopened = await openTestEngine({ root, allowInconsistentState: true })
    await expect(reopened.query(owner, 'select * from models.__stage_orphan')).rejects.toThrow()
    expect((await duckdbOf(reopened).tables()).map((t) => `${t.schema}.${t.table}`)).toEqual(['models.items'])
  })
})

describe('Write-Audit-Publish model checks', () => {
  test('runs unique, not_null, accepted_values, and sql checks with at most 3 sample rows and exact offending count', async () => {
    const engine = await openTestEngine({ blank: true })
    await writeModelOnDisk(
      engine,
      'orders',
      `select * from (values
        (1, 10, 'open'),
        (1, 20, 'bad_1'),
        (2, null, 'bad_2'),
        (3, -5, 'bad_3'),
        (4, -1, 'bad_4'),
        (5, -2, 'bad_5'),
        (6, -3, 'open')
      ) t(id, amount, status)`,
      [
        { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'warn' },
        { id: 'amount_present', kind: 'not_null', columns: ['amount'], onFail: 'warn' },
        {
          id: 'valid_status',
          kind: 'accepted_values',
          column: 'status',
          values: ['open', 'closed'],
          onFail: 'warn',
        },
        {
          id: 'non_negative_amount',
          kind: 'sql',
          sql: 'select id, amount from {{this}} where amount < 0 order by id',
          onFail: 'warn',
        },
      ],
    )

    const statuses = await engine['modelRuntime'].buildModels()
    const orders = statuses.find((s) => s.name === 'orders')!
    expect(orders.error).toBeNull()
    expect(orders.rebuilt).toBe(true)
    expect(orders.checkStatus).toBe('warning')
    expect(orders.heldLive).toBe(false)

    const detail = await engine.modelChecks(owner, 'orders')
    expect(detail.status).toBe('warning')
    expect(detail.heldLive).toBe(false)
    expect(detail.checks).toMatchObject([
      { id: 'unique_id', kind: 'unique', status: 'failed', offendingCount: 1 },
      { id: 'amount_present', kind: 'not_null', status: 'failed', offendingCount: 1 },
      { id: 'valid_status', kind: 'accepted_values', status: 'failed', offendingCount: 5 },
      { id: 'non_negative_amount', kind: 'sql', status: 'failed', offendingCount: 4 },
    ])
    const samples = detail.checks.map((check) => (check.status === 'failed' ? check.sampleRows : []))
    for (const rows of samples) {
      expect(rows.length).toBeLessThanOrEqual(3)
    }
    expect(samples[2]).toHaveLength(3)
    expect(samples[3]).toEqual([
      { id: 3, amount: -5 },
      { id: 4, amount: -1 },
      { id: 5, amount: -2 },
    ])
  })

  test('blocking check failure drops staged table and keeps earlier live table, revision, and downstream model untouched', async () => {
    const engine = await openTestEngine({ blank: true })
    await engine.saveModel(owner, 'orders', 'select 1 as id, 100 as amount', {
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
    })
    await engine.saveModel(owner, 'totals', 'select sum(amount) as total from models.orders')
    const revBefore = (await engine['revisions'].all()).get('models.orders')
    expect((await engine.query(owner, 'select total from models.totals')).rows).toEqual([{ total: 100 }])

    await writeModelOnDisk(engine, 'orders', 'select * from (values (1, 100), (1, 200)) t(id, amount)')
    const statuses = await engine['modelRuntime'].buildModels()
    const orders = statuses.find((s) => s.name === 'orders')!
    const totals = statuses.find((s) => s.name === 'totals')!

    expect(orders.rebuilt).toBe(false)
    expect(orders.checkStatus).toBe('blocked')
    expect(orders.heldLive).toBe(true)
    expect(orders.error).toContain('unique_id')
    expect(totals.rebuilt).toBe(false)

    expect((await engine['revisions'].all()).get('models.orders')).toBe(revBefore)
    expect((await engine.query(owner, 'select * from models.orders')).rows).toEqual([{ id: 1, amount: 100 }])
    expect((await engine.query(owner, 'select total from models.totals')).rows).toEqual([{ total: 100 }])
    await expect(engine.query(owner, 'select * from models.__stage_orders')).rejects.toThrow()

    const detail = await engine.modelChecks(owner, 'orders')
    expect(detail.status).toBe('blocked')
    expect(detail.heldLive).toBe(true)
    expect(detail.checks[0]).toMatchObject({
      id: 'unique_id',
      status: 'failed',
      offendingCount: 1,
    })
  })

  test('unreadable sidecar fails closed on that model while other models build cleanly, and new blocked model stays unpublished', async () => {
    const engine = await openTestEngine({ blank: true })
    await engine.saveModel(owner, 'healthy', 'select 1 as id')
    await engine.saveModel(owner, 'existing', 'select 10 as v')

    await writeModelOnDisk(engine, 'existing', 'select 20 as v', '{ invalid json')
    await writeModelOnDisk(engine, 'brand_new', 'select * from (values (1), (1)) t(id)', [
      { id: 'unique_id', kind: 'unique', columns: ['id'] },
    ])
    await writeModelOnDisk(engine, 'healthy', 'select 2 as id')

    const statuses = await engine['modelRuntime'].buildModels()
    const byName = new Map(statuses.map((s) => [s.name, s]))

    expect(byName.get('healthy')?.rebuilt).toBe(true)
    expect((await engine.query(owner, 'select id from models.healthy')).rows).toEqual([{ id: 2 }])

    expect(byName.get('existing')?.checkStatus).toBe('blocked')
    expect(byName.get('existing')?.heldLive).toBe(true)
    expect((await engine.query(owner, 'select v from models.existing')).rows).toEqual([{ v: 10 }])
    expect((await engine.modelChecks(owner, 'existing')).sidecarError).toContain('models/existing.json')

    expect(byName.get('brand_new')?.checkStatus).toBe('blocked')
    expect(byName.get('brand_new')?.heldLive).toBe(false)
    await expect(engine.query(owner, 'select * from models.brand_new')).rejects.toThrow()
  })

  test('SQL errors and timeouts inside check queries count as check failures respecting onFail', async () => {
    const engine = await openTestEngine({ blank: true, duckdb: { queryTimeoutMs: 150 } })
    await writeModelOnDisk(engine, 'checked', 'select 1 as id', [
      {
        id: 'missing_col',
        kind: 'sql',
        sql: 'select nope from {{this}}',
        onFail: 'warn',
      },
      {
        id: 'too_slow',
        kind: 'sql',
        sql: 'select * from {{this}} join range(1000000000000) r on true',
        onFail: 'block',
      },
    ])

    const statuses = await engine['modelRuntime'].buildModels()
    const checked = statuses.find((s) => s.name === 'checked')!
    expect(checked.checkStatus).toBe('blocked')
    expect(checked.rebuilt).toBe(false)

    const detail = await engine.modelChecks(owner, 'checked')
    expect(detail.checks[0]).toMatchObject({
      id: 'missing_col',
      status: 'error',
      error: expect.stringContaining('nope'),
    })
    expect(detail.checks[1]).toMatchObject({
      id: 'too_slow',
      status: 'error',
      error: expect.stringContaining('Query stopped after'),
    })
  })

  test('cross-table sql check dependencies feed topological ordering, cycle detection, inputKey rebuilds, and Readers', async () => {
    const engine = await openTestEngine({ blank: true })
    await engine.saveModel(owner, 'ref_table', 'select 1 as id')
    await engine.saveModel(owner, 'checked_model', 'select 1 as id', {
      checks: [
        {
          id: 'exists_in_ref',
          kind: 'sql',
          sql: 'select t.id from {{this}} t left join models.ref_table r on r.id = t.id where r.id is null',
          onFail: 'block',
        },
      ],
    })

    const deleted = engine.deleteModel(owner, 'ref_table')
    const error = (await deleted.catch((e: unknown) => e)) as Error
    expect(error).toBeInstanceOf(UnconfirmedReaders)
    expect((error as UnconfirmedReaders).readers).toEqual([{ kind: 'model', id: 'checked_model' }])

    await engine.saveModel(owner, 'ref_table', 'select 2 as id')
    const detail = await engine.modelChecks(owner, 'checked_model')
    expect(detail.status).toBe('blocked')
    expect(detail.heldLive).toBe(true)
    expect(detail.checks[0]).toMatchObject({ id: 'exists_in_ref', status: 'failed', offendingCount: 1 })

    await writeModelOnDisk(engine, 'ref_table', 'select id from models.checked_model')
    const cycleStatuses = await engine['modelRuntime'].buildModels()
    expect(cycleStatuses.some((s) => s.error?.includes('Model cycle:'))).toBe(true)
  })

  test('saveModel rolls back sql and json when own blocking check fails, and deleteModel removes sidecar with undo support', async () => {
    const engine = await openTestEngine({ blank: true })
    await engine.saveModel(owner, 'items', 'select 1 as id', {
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
    })
    const jsonPath = join(workspaceOf(engine).root, 'models', 'items.json')
    expect(existsSync(jsonPath)).toBe(true)

    await expect(engine.saveModel(owner, 'items', 'select * from (values (1), (1)) t(id)')).rejects.toThrow(
      'unique_id',
    )
    expect((await engine.query(owner, 'select id from models.items')).rows).toEqual([{ id: 1 }])
    expect((await engine.modelChecks(owner, 'items')).status).toBe('passing')

    await engine.deleteModel(owner, 'items')
    expect(existsSync(jsonPath)).toBe(false)
    const [latest] = await engine.historyEntries(owner)
    await engine.undo(owner, { id: latest!.id })
    expect(existsSync(jsonPath)).toBe(true)
    expect((await engine.modelChecks(owner, 'items')).status).toBe('passing')

    const status = await historyOf(engine).diff(latest!.id)
    expect(status.map((f) => f.path).sort()).toEqual(['models/items.json', 'models/items.sql'])
  })

  test('held-live blocked models keep their earlier passing builtAt while check ranAt records the failure time', async () => {
    onCleanup(() => setSystemTime())
    setSystemTime(new Date('2026-11-30T10:00:00.000Z'))
    const engine = await openTestEngine({ blank: true })
    await engine.saveModel(owner, 'orders', 'select 1 as id', {
      checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
    })
    const initial = (await engine.overview(owner)).models.find((m) => m.name === 'orders')!
    expect(initial.builtAt).toBe('2026-11-30T10:00:00.000Z')

    setSystemTime(new Date('2026-11-30T10:05:00.000Z'))
    await writeModelOnDisk(engine, 'orders', 'select 1 as id union all select 1 as id')
    const statuses = await engine['modelRuntime'].buildModels()
    const blocked = statuses.find((m) => m.name === 'orders')!
    expect(blocked.checkStatus).toBe('blocked')
    expect(blocked.heldLive).toBe(true)
    expect(blocked.builtAt).toBe(initial.builtAt)

    const detail = await engine.modelChecks(owner, 'orders')
    expect(detail.ranAt).toBe('2026-11-30T10:05:00.000Z')
  })

  test('rejects sql checks whose only {{this}} appears in a comment or string literal', async () => {
    const engine = await openTestEngine({ blank: true })
    await expect(
      engine.saveModel(owner, 'orders', 'select 1 as id', {
        checks: [
          {
            id: 'comment_bypass',
            kind: 'sql',
            sql: 'select 1 where false -- from {{this}}',
            onFail: 'block',
          },
        ],
      }),
    ).rejects.toThrow('{{this}}')

    await expect(
      engine.saveModel(owner, 'orders', 'select 1 as id', {
        checks: [
          {
            id: 'string_bypass',
            kind: 'sql',
            sql: "select '{{this}}' where false",
            onFail: 'block',
          },
        ],
      }),
    ).rejects.toThrow('{{this}}')

    await engine.saveModel(owner, 'orders', 'select 1 as id', {
      checks: [
        {
          id: 'nested_query_this',
          kind: 'sql',
          sql: "select * from query('select * from {{this}} where id < 0')",
          onFail: 'block',
        },
      ],
    })
    expect((await engine.modelChecks(owner, 'orders')).status).toBe('passing')

    await writeModelOnDisk(engine, 'legacy-report', 'select 42 as answer')
    const legacy = (await engine['modelRuntime'].buildModels()).find((m) => m.name === 'legacy-report')!
    expect(legacy.error).toBeNull()
    expect(legacy.checkStatus).toBe('none')
  })

  test('isolates a filesystem-unreadable sidecar directory to that model and rolls back SQL if sidecar write fails', async () => {
    const engine = await openTestEngine({ blank: true })
    await engine.saveModel(owner, 'good', 'select 1 as id')
    await engine.saveModel(owner, 'broken_sidecar', 'select 2 as id')

    const sidecarPath = join(workspaceOf(engine).root, 'models', 'broken_sidecar.json')
    await mkdir(sidecarPath)

    const statuses = await engine['modelRuntime'].buildModels()
    const good = statuses.find((m) => m.name === 'good')!
    const broken = statuses.find((m) => m.name === 'broken_sidecar')!
    expect(good.error).toBeNull()
    expect(broken.checkStatus).toBe('blocked')
    expect(broken.heldLive).toBe(true)

    await expect(
      engine.saveModel(owner, 'broken_sidecar', 'select 99 as id', {
        checks: [{ id: 'unique_id', kind: 'unique', columns: ['id'] }],
      }),
    ).rejects.toThrow()
    const sqlOnDisk = await readFile(join(workspaceOf(engine).root, 'models', 'broken_sidecar.sql'), 'utf8')
    expect(sqlOnDisk.trim()).toBe('select 2 as id')
  })
})
