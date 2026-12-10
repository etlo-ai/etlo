import { afterEach, describe, expect, test } from 'bun:test'
import type { DuckDBConnection } from '@duckdb/node-api'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, duckdbOf, onCleanup, openTestEngine } from '../testing/harness.ts'
import { DuckDB } from './duckdb.ts'

afterEach(cleanup)

async function openPlainWarehouse(settings?: { modelTimeoutMs?: number }) {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-model-staging-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'warehouse.duckdb')
  const db = await DuckDB.open(path, settings)
  let closed = false
  onCleanup(async () => {
    if (!closed) await db.close()
  })
  return {
    db,
    path,
    markClosed: () => {
      closed = true
    },
  }
}

function watchStageRun(db: DuckDB, onStage: () => void | Promise<void>) {
  const wrap = (conn: DuckDBConnection) => {
    const run = conn.run.bind(conn)
    conn.run = (async (sql: string, ...args: unknown[]) => {
      if (sql.startsWith('create or replace table')) await onStage()
      return run(sql, ...(args as []))
    }) as typeof conn.run
    return conn
  }
  wrap(db['writer'])
  const instance = db['instance']
  const connect = instance.connect.bind(instance)
  instance.connect = async () => wrap(await connect())
}

describe('off-queue model staging', () => {
  test('does not block concurrent transactions or writes while a slow model query runs', async () => {
    const engine = await openTestEngine({ blank: true, duckdb: { modelTimeoutMs: 500 } })
    const db = duckdbOf(engine)
    await db.write((conn) => conn.run('create table main.events (id int)'))
    const started = Promise.withResolvers<void>()
    watchStageRun(db, () => started.resolve())

    let settled = false
    const staging = db
      .stageModel('slow', 'select count(*)::bigint as n from range(1000000000000)')
      .then(
        () => null,
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true
      })
    await started.promise

    await db.transaction((conn) => conn.run('insert into main.events values (1)'))
    await db.write((conn) => conn.run('insert into main.events values (2)'))
    expect(settled).toBe(false)
    expect(await staging).toEqual(new Error('Query stopped after 0.5s'))
    expect((await db.select('select id from main.events order by id', 10)).rows).toEqual([
      { id: 1 },
      { id: 2 },
    ])
  })

  test('lets concurrent writes commit while staging is in flight and still publishes cleanly', async () => {
    const engine = await openTestEngine({ blank: true })
    const db = duckdbOf(engine)
    await db.write((conn) => conn.run('create table main.events (id int)'))
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    watchStageRun(db, async () => {
      entered.resolve()
      await release.promise
    })

    let settled = false
    const staging = db.stageModel('summary', 'select count(*)::int as n from main.events').finally(() => {
      settled = true
    })
    await entered.promise

    await db.transaction((conn) => conn.run('insert into main.events values (1), (2)'))
    await db.write((conn) => conn.run('insert into main.events values (3)'))
    expect(settled).toBe(false)

    release.resolve()
    await staging
    await db.publishStagedModel('summary')
    expect((await db.select('select n from models.summary', 10)).rows).toEqual([{ n: 3 }])
  })

  test('validates read-only SELECT before opening a staging connection', async () => {
    const { db } = await openPlainWarehouse()
    await db.select('select 1 as ready', 10)
    const instance = db['instance']
    const connect = instance.connect.bind(instance)
    let opened = 0
    instance.connect = async () => {
      opened++
      return connect()
    }

    await expect(db.stageModel('bad', 'drop table if exists main.events')).rejects.toThrow(
      'Only SELECT queries are allowed',
    )
    await expect(db.stageModel('multi', 'select 1; select 2')).rejects.toThrow(
      'Expected one statement, got 2',
    )
    expect(opened).toBe(0)
  })

  test('closes its dedicated connection on success, runtime error, and timeout', async () => {
    const { db } = await openPlainWarehouse({ modelTimeoutMs: 150 })
    await db.select('select 1 as ready', 10)
    const instance = db['instance']
    const connect = instance.connect.bind(instance)
    let opened = 0
    let closed = 0
    instance.connect = async () => {
      opened++
      const conn = await connect()
      const closeSync = conn.closeSync.bind(conn)
      conn.closeSync = () => {
        closed++
        closeSync()
      }
      return conn
    }

    await db.stageModel('ok', 'select 42 as answer')
    expect({ opened, closed }).toEqual({ opened: 1, closed: 1 })
    await db.publishStagedModel('ok')
    expect((await db.select('select answer from models.ok', 10)).rows).toEqual([{ answer: 42 }])

    await expect(db.stageModel('boom', "select 'not-a-number'::int as n")).rejects.toThrow()
    expect({ opened, closed }).toEqual({ opened: 2, closed: 2 })

    await expect(
      db.stageModel('slow', 'select count(*)::bigint as n from range(1000000000000)'),
    ).rejects.toThrow('Query stopped after 0.15s')
    expect({ opened, closed }).toEqual({ opened: 3, closed: 3 })
  })

  test('waits for in-flight model staging when closing and refuses staging started after close', async () => {
    const { db, path, markClosed } = await openPlainWarehouse()
    await db.select('select 1 as ready', 10)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const events: string[] = []

    const instance = db['instance']
    const connect = instance.connect.bind(instance)
    instance.connect = async () => {
      const conn = await connect()
      const run = conn.run.bind(conn)
      conn.run = (async (sql: string, ...args: unknown[]) => {
        if (sql.startsWith('create or replace table')) {
          entered.resolve()
          await release.promise
        }
        return run(sql, ...(args as []))
      }) as typeof conn.run
      const closeSync = conn.closeSync.bind(conn)
      conn.closeSync = () => {
        events.push('staging-conn-closed')
        closeSync()
      }
      return conn
    }
    const closeInstance = instance.closeSync.bind(instance)
    instance.closeSync = () => {
      events.push('instance-closed')
      closeInstance()
    }

    const staging = db.stageModel('inflight', 'select 7 as n')
    await entered.promise

    const closing = db.close()
    markClosed()
    await expect(db.stageModel('late', 'select 1 as n')).rejects.toThrow('Warehouse is closed')
    expect(events).toEqual([])

    release.resolve()
    await Promise.all([staging, closing])
    expect(events).toEqual(['staging-conn-closed', 'instance-closed'])

    const reopened = await DuckDB.open(path)
    onCleanup(() => reopened.close())
    await reopened.publishStagedModel('inflight')
    expect((await reopened.select('select n from models.inflight', 10)).rows).toEqual([{ n: 7 }])
  })

  test('skips checkpoint cleanly while a model build is staging on another connection', async () => {
    const { db } = await openPlainWarehouse({ modelTimeoutMs: 500 })
    await db.select('select 1 as ready', 10)
    const started = Promise.withResolvers<void>()
    watchStageRun(db, () => started.resolve())

    const staging = db.stageModel('busy', 'select count(*)::bigint as n from range(1000000000000)').then(
      () => null,
      (error: unknown) => error,
    )
    await started.promise

    const checkpoint = await db.checkpoint()
    expect(['checkpointed', 'skipped-while-a-query-ran']).toContain(checkpoint)
    expect(await staging).toEqual(new Error('Query stopped after 0.5s'))
  })

  test('keeps publish, drop, and sweep working alongside off-queue staging', async () => {
    const { db } = await openPlainWarehouse()
    await db.stageModel('keep_me', 'select 1 as id')
    await db.stageModel('drop_me', 'select 2 as id')
    await db.stageModel('sweep_me', 'select 3 as id')

    await db.publishStagedModel('keep_me')
    await db.dropStagedModel('drop_me')
    const swept = await db.sweepStagedModels()

    expect(swept).toEqual(['__stage_sweep_me'])
    expect((await db.select('select id from models.keep_me', 10)).rows).toEqual([{ id: 1 }])
  })

  test('completes incremental model staging invoked while two compaction barriers overlap without deadlocking', async () => {
    const { db } = await openPlainWarehouse()
    await db.write(async (conn) => {
      await conn.run('create table main.events (id int, value int)')
      await conn.run('insert into main.events values (1, 10), (2, 20), (3, 30)')
      await conn.run('create table models.inc_events as select id, value from main.events where id <= 2')
    })

    const barrierEntered = Promise.withResolvers<void>()
    const releaseBarrier = Promise.withResolvers<void>()
    const barrier1 = db['withBarrier'](async () => {
      barrierEntered.resolve()
      await releaseBarrier.promise
      return 'barrier-1'
    })
    await barrierEntered.promise

    const compaction2 = db.compact({ force: true })
    const staging = db.stageIncrementalModel(
      'inc_events',
      'select id, value from main.events',
      'id >= 2',
      false,
    )

    releaseBarrier.resolve()

    const [firstResult, compactionResult] = await Promise.all([barrier1, compaction2, staging])
    expect(firstResult).toBe('barrier-1')
    expect(compactionResult.status).toBe('compacted')

    const published = await db.publishIncrementalModel('inc_events', 'id >= 2', false)
    expect(published.kind).toBe('published')
    const rows = await db.rows<{ id: number; value: number }>(
      'select id, value from models.inc_events order by id',
    )
    expect(rows).toEqual([
      { id: 1, value: 10 },
      { id: 2, value: 20 },
      { id: 3, value: 30 },
    ])
  }, 5000)

  test('drains in-flight incremental model staging before compacting and refuses staging after close', async () => {
    const { db, markClosed } = await openPlainWarehouse()
    await db.write(async (conn) => {
      await conn.run('create table main.events (id int)')
      await conn.run('insert into main.events values (1), (2)')
      await conn.run('create table models.inc_drain as select id from main.events where id = 1')
    })

    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    watchStageRun(db, async () => {
      entered.resolve()
      await release.promise
    })

    const staging = db.stageIncrementalModel('inc_drain', 'select id from main.events', 'id >= 2', false)
    await entered.promise

    const compacting = db.compact({ force: true })
    release.resolve()

    const [, compactionResult] = await Promise.all([staging, compacting])
    expect(compactionResult.status).toBe('compacted')
    const published = await db.publishIncrementalModel('inc_drain', 'id >= 2', false)
    expect(published.kind).toBe('published')
    expect(await db.rows<{ id: number }>('select id from models.inc_drain order by id')).toEqual([
      { id: 1 },
      { id: 2 },
    ])

    await db.close()
    markClosed()
    await expect(
      db.stageIncrementalModel('inc_drain', 'select id from main.events', 'id >= 2', false),
    ).rejects.toThrow('Warehouse is closed')
  }, 5000)
})
