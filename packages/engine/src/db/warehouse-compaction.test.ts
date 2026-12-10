import { afterEach, describe, expect, test } from 'bun:test'
import { DuckDBInstance } from '@duckdb/node-api'
import { chmod, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  cleanup,
  closeTestEngine,
  duckdbOf,
  fingerprints,
  inProcess,
  onCleanup,
  openTestEngine,
  owner,
  recordingLogger,
  temporaryFolder,
  TEST_WAREHOUSE_KEY,
  until,
  workspaceOf,
} from '../testing/harness.ts'
import { oneRowConnector } from '../testing/sync-reset.ts'
import { DuckDB, WAREHOUSE_CATALOG } from './duckdb.ts'
import {
  compactionPaths,
  compactWarehouseFile,
  DEFAULT_COMPACTION_THRESHOLDS,
  needsCompaction,
  sanitizeCompactionError,
  sweepCompactionArtifacts,
} from './warehouse-compaction.ts'

afterEach(cleanup)

const SECRET_NEEDLE = 'needle-compaction-encrypted-9c41a'

function tempDir(prefix = 'etlo-compaction-') {
  return temporaryFolder(prefix)
}

async function openStandalone(encrypted: boolean) {
  const dir = await tempDir()
  const path = join(dir, 'warehouse.duckdb')
  const db = await DuckDB.open(
    path,
    encrypted ? { encryptionKey: TEST_WAREHOUSE_KEY, checkExtensionSignatures: false } : {},
  )
  let closed = false
  onCleanup(async () => {
    if (!closed) await db.close()
  })
  return {
    dir,
    path,
    db,
    close: async () => {
      if (closed) return
      closed = true
      await db.close()
    },
  }
}

async function createFragmentedWarehouse(db: DuckDB) {
  await db.defineLocalTime('America/New_York' as never)
  await db.write(async (conn) => {
    await conn.run(`
      create schema if not exists src;
      create table src.events (
        id bigint,
        created_at timestamp,
        payload varchar,
        _sync_errors varchar,
        _synced_at timestamp,
        _deleted boolean default false,
        _valid_from timestamp,
        _valid_to timestamp,
        _active boolean
      );
      insert into src.events
      select
        range,
        timestamp '2025-01-01' + interval (range % 180) day,
        '${SECRET_NEEDLE}',
        null,
        timestamp '2026-01-01',
        false,
        timestamp '2026-01-01',
        null,
        true
      from range(20000);
      create view src.events__current as
        select id, created_at, payload, _sync_errors, _synced_at, _deleted
        from src.events where _active and not _deleted;
      create table models.daily_counts as
        select cast(local_time(created_at) as date) as day, count(*)::bigint as n
        from src.events__current group by 1;
      insert into _sync.stream_state values ('src', 'events', '{"cursor": 99}', timestamp '2026-01-01 00:00:00');
      insert into _sync.stream_mode values ('src', 'events', 'append_history');
      create table src.churn_a as
        select range as id, hash(range)::varchar || hash(range + 1)::varchar || hash(range + 2)::varchar || hash(range + 3)::varchar as blob from range(40000);
      create table src.churn_b as
        select range as id, hash(range + 4)::varchar || hash(range + 5)::varchar || hash(range + 6)::varchar || hash(range + 7)::varchar as blob from range(40000);
    `)
  })
  await db.checkpoint()
  await db.write(async (conn) => {
    await conn.run('drop table src.churn_a')
    await conn.run('drop table src.churn_b')
  })
  await db.checkpoint()
}

describe('storage usage metadata and threshold gating', () => {
  test('reports live vs free blocks and gates compaction on free ratio and reclaimable bytes', async () => {
    const { db } = await openStandalone(true)
    const fresh = await db.storageUsage()
    expect(fresh.blockSizeBytes).toBeGreaterThan(0)
    expect(fresh.totalBlocks).toBeGreaterThanOrEqual(fresh.usedBlocks)
    expect(fresh.freeBytes).toBe(fresh.freeBlocks * fresh.blockSizeBytes)
    expect(needsCompaction(fresh, DEFAULT_COMPACTION_THRESHOLDS)).toBe(false)

    await createFragmentedWarehouse(db)
    const fragmented = await db.storageUsage()
    expect(fragmented.freeBlocks).toBeGreaterThan(0)
    expect(fragmented.freeRatio).toBeGreaterThan(0.35)
    expect(fragmented.freeBytes).toBeGreaterThan(1024 * 1024)

    const skippedHighBytes = await db.compact({
      thresholds: { minFreeRatio: 0.35, minReclaimableBytes: 512 * 1024 * 1024 },
    })
    expect(skippedHighBytes).toMatchObject({ status: 'skipped', reason: 'below-threshold' })

    const skippedHighRatio = await db.compact({
      thresholds: { minFreeRatio: 0.99, minReclaimableBytes: 1 },
    })
    expect(skippedHighRatio).toMatchObject({ status: 'skipped', reason: 'below-threshold' })

    const compacted = await db.compact({
      thresholds: { minFreeRatio: 0.35, minReclaimableBytes: 1024 * 1024 },
    })
    expect(compacted.status).toBe('compacted')
    if (compacted.status === 'compacted') {
      expect(compacted.bytesAfter).toBeLessThan(compacted.bytesBefore)
      expect(compacted.reclaimedBytes).toBe(compacted.bytesBefore - compacted.bytesAfter)
      expect(compacted.usageAfter.freeBlocks).toBe(0)
    }
  })

  test('skips compaction on an in-memory warehouse', async () => {
    const db = await DuckDB.open(':memory:')
    onCleanup(() => db.close())
    expect(await db.compact({ force: true })).toEqual({ status: 'skipped', reason: 'in-memory' })
  })
})

describe.each([
  ['encrypted', true],
  ['unencrypted', false],
])('%s warehouse compaction', (_label, encrypted) => {
  test('reclaims dead blocks and preserves schemas, views, macros, defaults, constraints, and _sync state', async () => {
    const { dir, path, db } = await openStandalone(encrypted)
    await chmod(path, 0o600)
    await createFragmentedWarehouse(db)
    const sizeBefore = (await stat(path)).size

    const result = await db.compact({
      thresholds: { minFreeRatio: 0.35, minReclaimableBytes: 1024 * 1024 },
    })
    expect(result.status).toBe('compacted')
    const sizeAfter = (await stat(path)).size
    expect(sizeAfter).toBeLessThan(sizeBefore * 0.5)
    expect((await stat(path)).mode & 0o777).toBe(0o600)

    const files = await readdir(dir)
    expect(files.filter((name) => name.includes('.compact'))).toEqual([])

    const viewCount = await db.select('select count(*)::int as n from src.events__current', 10)
    expect(viewCount.rows).toEqual([{ n: 20000 }])

    const modelRows = await db.select(
      'select count(*)::int as days, sum(n)::int as total from models.daily_counts',
      10,
    )
    expect(modelRows.rows).toEqual([{ days: 180, total: 20000 }])

    const stateRows = await db.rows<{ state: string }>(
      "select state::varchar as state from _sync.stream_state where source_id = 'src' and stream = 'events'",
    )
    expect(stateRows).toEqual([{ state: '{"cursor": 99}' }])

    const modeRows = await db.rows<{ mode: string }>(
      "select mode from _sync.stream_mode where source_id = 'src' and stream = 'events'",
    )
    expect(modeRows).toEqual([{ mode: 'append_history' }])

    const macroResult = await db.select(
      "select local_time(timestamp '2026-06-01 12:00:00')::varchar as t",
      10,
    )
    expect(macroResult.rows).toEqual([{ t: '2026-06-01 08:00:00' }])

    const defaultRows = await db.rows<{ column_default: string | null }>(
      "select column_default from information_schema.columns where table_schema = 'src' and table_name = 'events' and column_name = '_deleted'",
    )
    expect(defaultRows).toEqual([{ column_default: 'false' }])

    const pkRows = await db.rows<{ constraint_type: string }>(
      "select constraint_type from duckdb_constraints() where schema_name = '_sync' and table_name = 'stream_state' and constraint_type = 'PRIMARY KEY'",
    )
    expect(pkRows).toHaveLength(1)

    const security = await db.select(
      `select current_setting('TimeZone') as tz,
              current_setting('enable_external_access') as external,
              current_setting('lock_configuration') as locked`,
      10,
    )
    expect(security.rows[0]).toEqual({ tz: 'UTC', external: false, locked: true })

    if (encrypted) {
      expect((await readFile(path)).includes(SECRET_NEEDLE)).toBe(false)
      const version = await db.rows<{ v: string }>(
        `select tags['storage_version'] as v from duckdb_databases() where database_name = '${WAREHOUSE_CATALOG}'`,
      )
      expect(version).toEqual([{ v: 'v2.0.0+' }])
      await expect(DuckDBInstance.create(path)).rejects.toThrow('Cannot open encrypted database')
    }
  })
})

describe('re-clustering drifted tables during compaction', () => {
  test('re-clusters a drifted multi-row-group table and restores tight non-overlapping zonemaps', async () => {
    const { db } = await openStandalone(false)
    await db.write(async (conn) => {
      await conn.run(`
        create schema src;
        create table src.orders (
          id bigint,
          created_at timestamp,
          _deleted boolean default false
        );
        insert into src.orders
        select
          range,
          timestamp '2025-01-01' + interval ((range * 97) % 365) day,
          false
        from range(260000);
        create table src.churn as
          select range as id, md5(range::varchar) || md5((range + 1)::varchar) as blob from range(260000);
      `)
    })
    await db.checkpoint()
    await db.write((conn) => conn.run('drop table src.churn'))
    await db.checkpoint()

    const result = await db.compact({
      thresholds: { minFreeRatio: 0.2, minReclaimableBytes: 1024 * 1024 },
    })
    expect(result.status).toBe('compacted')
    if (result.status === 'compacted') {
      expect(result.reclusteredTables).toContain('src.orders')
    }

    const groups = await db.rows<{ row_group_id: number; min_ts: string; max_ts: string }>(
      `select row_group_id,
              min(stats.min::varchar) as min_ts,
              max(stats.max::varchar) as max_ts
       from pragma_storage_info('"src"."orders"')
       where column_name = 'created_at' and segment_type != 'VALIDITY'
       group by row_group_id
       order by row_group_id`,
    )
    expect(groups.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < groups.length; i++) {
      expect(groups[i]!.min_ts >= groups[i - 1]!.max_ts).toBe(true)
    }

    const total = await db.select('select count(*)::int as n from src.orders', 10)
    expect(total.rows).toEqual([{ n: 260000 }])
  })
})

describe('concurrency and crash safety', () => {
  test('preserves in-flight reads and writes queued across a compaction swap', async () => {
    const { db } = await openStandalone(true)
    await createFragmentedWarehouse(db)

    const reads = Array.from({ length: 10 }, () =>
      db.select('select count(*)::int as n from src.events__current', 10),
    )
    const compacting = db.compact({
      thresholds: { minFreeRatio: 0.35, minReclaimableBytes: 1024 * 1024 },
    })
    const writeAfter = db.transaction(async (conn) => {
      await conn.run(
        `insert into _sync.stream_state values ('src', 'after_compact', '{"ok": true}', timestamp '2026-01-02 00:00:00')`,
      )
    })
    const moreReads = Array.from({ length: 6 }, () =>
      db.select('select count(*)::int as n from models.daily_counts', 10),
    )

    const [readResults, compactionResult, , postReadResults] = await Promise.all([
      Promise.all(reads),
      compacting,
      writeAfter,
      Promise.all(moreReads),
    ])

    expect(compactionResult.status).toBe('compacted')
    for (const r of readResults) expect(r.rows).toEqual([{ n: 20000 }])
    for (const r of postReadResults) expect(r.rows).toEqual([{ n: 180 }])
    const saved = await db.rows<{ state: string }>(
      "select state::varchar as state from _sync.stream_state where source_id = 'src' and stream = 'after_compact'",
    )
    expect(saved).toEqual([{ state: '{"ok": true}' }])
  })

  test('sweeps orphaned sibling compaction files on next open while leaving the original warehouse intact', async () => {
    const { dir, path, db, close } = await openStandalone(true)
    await db.write((conn) => conn.run(`create table main.marker as select '${SECRET_NEEDLE}' as text`))
    await db.checkpoint()
    await close()

    const { compactPath, compactWalPath, compactTempDir } = compactionPaths(path)
    await writeFile(compactPath, 'partial interrupted compaction bytes')
    await writeFile(compactWalPath, 'partial wal bytes')
    await mkdir(compactTempDir, { recursive: true })
    await writeFile(join(compactTempDir, 'spill.tmp'), 'spill')

    const reopened = await DuckDB.open(path, {
      encryptionKey: TEST_WAREHOUSE_KEY,
      checkExtensionSignatures: false,
    })
    onCleanup(() => reopened.close())

    const files = await readdir(dir)
    expect(files.filter((name) => name.includes('.compact'))).toEqual([])
    const rows = await reopened.select('select text from main.marker', 10)
    expect(rows.rows).toEqual([{ text: SECRET_NEEDLE }])

    expect(await sweepCompactionArtifacts(path)).toEqual([])
  })

  test('sanitizes encryption keys from compaction errors and never leaks them to callers or logs', async () => {
    const secretKey = 'c2VjcmV0LXdhcmVob3VzZS1rZXktbXVzdC1ub3QtbGVhaw=='
    const dir = await tempDir()
    const missingSource = join(dir, 'missing.duckdb')
    const compactPath = compactionPaths(missingSource).compactPath

    let caught: unknown
    try {
      await compactWarehouseFile({
        sourcePath: missingSource,
        compactPath,
        settings: { encryptionKey: secretKey, checkExtensionSignatures: false },
        expectedSnapshot: { schemas: [], tables: [], views: [], macros: [] },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const err = caught as Error
    expect(err.message).not.toContain(secretKey)
    expect(err.cause).toBeUndefined()

    const sanitized = sanitizeCompactionError(
      new Error(`Parser Error: ATTACH '${missingSource}' (ENCRYPTION_KEY '${secretKey}')`),
      secretKey,
    )
    expect(sanitized.message).toContain('[warehouse key]')
    expect(sanitized.message).not.toContain(secretKey)
    expect(sanitized.cause).toBeUndefined()
  })

  test('keeps the original warehouse usable when compaction fails mid-flight', async () => {
    const { dir, path, db } = await openStandalone(true)
    await createFragmentedWarehouse(db)
    const { compactPath } = compactionPaths(path)
    await mkdir(compactPath, { recursive: true })
    await writeFile(join(compactPath, 'blocker'), 'forces attach failure')

    await expect(
      db.compact({ thresholds: { minFreeRatio: 0.35, minReclaimableBytes: 1024 * 1024 } }),
    ).rejects.toThrow()

    const files = await readdir(dir)
    expect(files.filter((name) => name.includes('.compact'))).toEqual([])
    const stillWorking = await db.select('select count(*)::int as n from src.events__current', 10)
    expect(stillWorking.rows).toEqual([{ n: 20000 }])
  })

  test('aborts compaction before swap when integrity verification detects a mismatch', async () => {
    const { dir, path, db, close } = await openStandalone(true)
    await db.write((conn) => conn.run(`create table main.marker as select 1 as id`))
    await db.checkpoint()
    await close()

    const { compactPath } = compactionPaths(path)
    await expect(
      compactWarehouseFile({
        sourcePath: path,
        compactPath,
        settings: { encryptionKey: TEST_WAREHOUSE_KEY, checkExtensionSignatures: false },
        expectedSnapshot: {
          schemas: ['main'],
          tables: [{ schema: 'main', table: 'marker', rowCount: 999 }],
          views: [],
          macros: [],
        },
      }),
    ).rejects.toThrow('Compacted warehouse verification failed')

    const files = await readdir(dir)
    expect(files.filter((name) => name.includes('.compact'))).toEqual([])
  })

  test('skips when busy under onlyWhenIdle and coalesces concurrent compact calls', async () => {
    const { db } = await openStandalone(false)
    await createFragmentedWarehouse(db)
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const activeWrite = db.write(async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise

    const busyResult = await db.compact({ onlyWhenIdle: true, force: true })
    expect(busyResult).toEqual({ status: 'skipped', reason: 'busy' })

    release.resolve()
    await activeWrite

    const [first, second] = await Promise.all([db.compact({ force: true }), db.compact({ force: true })])
    expect(first.status).toBe('compacted')
    expect(second).toEqual({ status: 'skipped', reason: 'already-running' })
  })

  test('completes writes queued behind an active write when compaction starts without deadlocking', async () => {
    const { db } = await openStandalone(false)
    await db.write((conn) => conn.run('create table main.seq (id int)'))

    const releaseFirst = Promise.withResolvers<void>()
    const firstStarted = Promise.withResolvers<void>()
    const w1 = db.write(async (conn) => {
      firstStarted.resolve()
      await releaseFirst.promise
      await conn.run('insert into main.seq values (1)')
    })
    await firstStarted.promise
    const w2 = db.write((conn) => conn.run('insert into main.seq values (2)'))
    const compacting = db.compact({ force: true })
    const w3 = db.write((conn) => conn.run('insert into main.seq values (3)'))
    releaseFirst.resolve()

    const [, , compactionResult] = await Promise.all([w1, w2, compacting, w3])
    expect(compactionResult.status).toBe('compacted')
    const rows = await db.rows<{ id: number }>('select id from main.seq order by id')
    expect(rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
  }, 5000)
})

describe('background compaction in Engine', () => {
  test('compacts automatically when idle, keeps revisions and security settings, and sweeps leftovers on open', async () => {
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({
      ...inProcess([oneRowConnector('sample', 'deal')]),
      log,
      duckdb: {
        compaction: { minFreeRatio: 0.35, minReclaimableBytes: 1024 * 1024 },
      },
    })
    await workspaceOf(engine).saveSource({ id: 'sample', name: 'Sample', connector: 'sample', config: {} })
    await engine.sync(owner, 'sample')
    const beforeFp = await fingerprints(engine, 'sample', 'deal')
    const db = duckdbOf(engine)
    await createFragmentedWarehouse(db)
    const path = join(engine.root, 'warehouse.duckdb')
    const sizeBefore = (await stat(path)).size

    await engine.saveModel(owner, 'after_churn', 'select count(*)::int as n from src.events__current')
    await until(
      () => lines.some((line) => line.level === 'info' && line.message.includes('Compacted warehouse')),
      (found) => found,
    )

    const sizeAfter = (await stat(path)).size
    expect(sizeAfter).toBeLessThan(sizeBefore * 0.6)
    expect(lines.map((line) => line.message).join('\n')).not.toContain(TEST_WAREHOUSE_KEY)
    expect(await fingerprints(engine, 'sample', 'deal')).toEqual(beforeFp)
    expect((await engine.query(owner, 'select n from models.after_churn')).rows).toEqual([{ n: 20000 }])
    await expect(engine.query(owner, "select * from read_csv('/etc/passwd')")).rejects.toThrow(
      'disabled by configuration',
    )

    const root = engine.root
    await closeTestEngine(engine)

    const { compactPath, compactWalPath } = compactionPaths(path)
    await writeFile(compactPath, 'aborted compact')
    await writeFile(compactWalPath, 'aborted wal')
    const reopened = await openTestEngine({ root })
    const files = await readdir(root)
    expect(files.filter((name) => name.includes('.compact'))).toEqual([])
    expect((await reopened.query(owner, 'select n from models.after_churn')).rows).toEqual([{ n: 20000 }])
    await closeTestEngine(reopened)
  })
})
