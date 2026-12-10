import { afterEach, describe, expect, test } from 'bun:test'
import { defineConnector } from '@etlo/connector-sdk'
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanup,
  closeTestEngine,
  duckdbOf,
  inProcess,
  onCleanup,
  openTestEngine,
  owner,
  recordingLogger,
  TEST_WAREHOUSE_KEY,
  workspaceOf,
} from '../testing/harness.ts'
import { divideMemoryLimit, DuckDB, UnreadableWarehouseError, WAREHOUSE_CATALOG } from './duckdb.ts'

afterEach(cleanup)

const NEEDLE = 'needle-in-the-warehouse-7f3a9c'

async function uncreatedWorkspaceRoot() {
  const parent = await mkdtemp(join(tmpdir(), 'etlo-duckdb-'))
  onCleanup(() => rm(parent, { recursive: true, force: true }))
  return join(parent, 'workspace')
}

async function closedWarehouse(root: string, duckdb?: { encryptionKey: string | undefined }) {
  const engine = await openTestEngine({ root, duckdb })
  await duckdbOf(engine).write((conn) => conn.run(`create table main.marker as select '${NEEDLE}' as text`))
  await closeTestEngine(engine)
  return join(root, 'warehouse.duckdb')
}

const marker = (engine: Awaited<ReturnType<typeof openTestEngine>>) =>
  engine.query(owner, 'select text from main.marker').then((result) => result.rows)

const mode = async (path: string) => (await stat(path)).mode & 0o777

describe('an encrypted warehouse', () => {
  test('is unreadable without the key, and plaintext never reaches the disk', async () => {
    const path = await closedWarehouse(await uncreatedWorkspaceRoot())
    expect((await readFile(path)).includes(NEEDLE)).toBe(false)
    await expect(DuckDB.open(path)).rejects.toThrow(
      'is encrypted, but the engine was started without a key. Unset ETLO_PLAIN_WAREHOUSE',
    )
    await expect(DuckDBInstance.create(path)).rejects.toThrow('Cannot open encrypted database')
  })

  test('keeps its data across close and reopen with the same key', async () => {
    const root = await uncreatedWorkspaceRoot()
    await closedWarehouse(root)
    const reopened = await openTestEngine({ root })
    expect(await marker(reopened)).toEqual([{ text: NEEDLE }])
  })

  test('refuses another key', async () => {
    const path = await closedWarehouse(await uncreatedWorkspaceRoot())
    const other = DuckDB.open(path, { encryptionKey: 'bm90LXRoZS1yaWdodC1rZXktYXQtYWxsLW5vLW5vLW5vMQ==' })
    await expect(other).rejects.toBeInstanceOf(UnreadableWarehouseError)
    await expect(other).rejects.toThrow('was encrypted with a different key')
  })

  test('spills next to the file, encrypted, with external access off and the settings locked', async () => {
    const sample = defineConnector({
      id: 'sample',
      name: 'Sample',
      version: '0.0.0',
      description: 'test',
      hosts: [],
      configFields: [],
      discover: async () => [
        { name: 'deal', syncMode: 'snapshot', primaryKey: ['id'], columns: { id: 'BIGINT' } },
      ],
      async *read() {
        yield { type: 'records', records: [{ id: 1 }] }
      },
    })
    const engine = await openTestEngine({ ...inProcess([sample]), inMemory: false })
    await workspaceOf(engine).saveSource({ id: 'sample', name: 'Sample', connector: 'sample', config: {} })
    const settings = await duckdbOf(engine).select(
      `select current_database() as db, current_setting('temp_directory') as temp,
              current_setting('temp_file_encryption') as encrypted_temp,
              current_setting('enable_external_access') as external, current_setting('lock_configuration') as locked`,
      1,
    )
    expect(settings.rows[0]).toEqual({
      db: 'wh',
      temp: join(workspaceOf(engine).root, 'warehouse.duckdb.tmp'),
      encrypted_temp: true,
      external: false,
      locked: true,
    })
    await engine.sync(owner, 'sample')
    const tables = await duckdbOf(engine).tables()
    expect(tables.map((table) => `${table.schema}.${table.table}`)).toContain('sample.deal')
  })
})

const ROWS_ENOUGH_TO_SHOW_A_LOST_BLOCK = 100_000

async function withAttachedWarehouse<T>(
  path: string,
  storageVersionAsked: string,
  use: (conn: DuckDBConnection) => Promise<T>,
) {
  const instance = await DuckDBInstance.create(':memory:')
  const conn = await instance.connect()
  try {
    await conn.run('install httpfs; load httpfs')
    const options = `encryption_key '${TEST_WAREHOUSE_KEY}', storage_version '${storageVersionAsked}'`
    await conn.run(`attach '${path}' as old (${options})`)
    const result = await use(conn)
    await conn.run('detach old')
    return result
  } finally {
    conn.closeSync()
    instance.closeSync()
  }
}

async function warehouseInTheV1_5StorageFormat(root: string) {
  await mkdir(root, { recursive: true })
  const path = join(root, 'warehouse.duckdb')
  const version = await withAttachedWarehouse(path, 'v1.5.0', async (conn) => {
    const rows = `select '${NEEDLE}' as text, range as n from range(${ROWS_ENOUGH_TO_SHOW_A_LOST_BLOCK})`
    await conn.run(`create table old.main.marker as ${rows}`)
    return storageVersion(conn, 'old')
  })
  return { path, version }
}

async function storageVersion(conn: DuckDBConnection, catalog: string) {
  const sql = `select tags['storage_version'] as version from duckdb_databases() where database_name = '${catalog}'`
  const reader = await conn.runAndReadAll(sql)
  return reader.getRowObjectsJson()[0]?.version
}

const warehouseStorageVersion = (engine: Awaited<ReturnType<typeof openTestEngine>>) =>
  duckdbOf(engine).write((conn) => storageVersion(conn, WAREHOUSE_CATALOG))

const markerCount = (engine: Awaited<ReturnType<typeof openTestEngine>>) =>
  engine
    .query(owner, 'select count(*)::int as n, min(text) as text from main.marker')
    .then((result) => result.rows)

describe('the warehouse storage format', () => {
  test('a new warehouse starts in the 2.0 format', async () => {
    const engine = await openTestEngine({ inMemory: false })
    expect(await warehouseStorageVersion(engine)).toBe('v2.0.0+')
  })

  test('a warehouse in the 1.5 format is upgraded to 2.0 on its first open, every row kept', async () => {
    const root = await uncreatedWorkspaceRoot()
    const older = await warehouseInTheV1_5StorageFormat(root)
    expect(older.version).toBe('v1.5.0+')

    const engine = await openTestEngine({ root })
    const allRows = [{ n: ROWS_ENOUGH_TO_SHOW_A_LOST_BLOCK, text: NEEDLE }]
    expect(await markerCount(engine)).toEqual(allRows)
    expect(await warehouseStorageVersion(engine)).toBe('v2.0.0+')
  })

  test('an upgraded warehouse opens again in the 2.0 format, every row kept', async () => {
    const root = await uncreatedWorkspaceRoot()
    await warehouseInTheV1_5StorageFormat(root)
    await closeTestEngine(await openTestEngine({ root }))

    const reopened = await openTestEngine({ root })
    expect(await markerCount(reopened)).toEqual([{ n: ROWS_ENOUGH_TO_SHOW_A_LOST_BLOCK, text: NEEDLE }])
    expect(await warehouseStorageVersion(reopened)).toBe('v2.0.0+')
  })

  test('an upgraded warehouse can no longer be attached in the 1.5 format, as an older Etlo would', async () => {
    const root = await uncreatedWorkspaceRoot()
    const { path } = await warehouseInTheV1_5StorageFormat(root)
    await closeTestEngine(await openTestEngine({ root }))

    const older = withAttachedWarehouse(path, 'v1.5.0', (conn) => storageVersion(conn, 'old'))
    await expect(older).rejects.toThrow(path)
  })
})

describe('a warehouse the key does not fit is set aside', () => {
  test('a plain file opened with a key', async () => {
    const root = await uncreatedWorkspaceRoot()
    const path = await closedWarehouse(root, { encryptionKey: undefined })
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({ root, log })

    await expect(engine.query(owner, 'select text from main.marker')).rejects.toThrow('marker')
    expect(await duckdbOf(engine).tables()).toEqual([])
    const files = await readdir(root)
    expect(files.filter((name) => name.startsWith('warehouse.duckdb.unreadable-'))).toHaveLength(1)
    expect(lines).toContainEqual({
      level: 'warn',
      message: expect.stringContaining(`${path} is not encrypted; moved it to warehouse.duckdb.unreadable-`),
    })
    expect(lines.map((line) => line.message).join('\n')).not.toContain(TEST_WAREHOUSE_KEY)
    const aside = files.find((name) => name.startsWith('warehouse.duckdb.unreadable-'))!
    expect(await mode(join(root, aside))).toBe(0o600)
    const old = await DuckDBInstance.create(join(root, aside))
    old.closeSync()
  })

  test('an encrypted file opened with another key', async () => {
    const root = await uncreatedWorkspaceRoot()
    const path = await closedWarehouse(root)
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({
      root,
      log,
      duckdb: { encryptionKey: 'bm90LXRoZS1yaWdodC1rZXktYXQtYWxsLW5vLW5vLW5vMQ==' },
    })
    expect(await duckdbOf(engine).tables()).toEqual([])
    expect(lines).toContainEqual({
      level: 'warn',
      message: expect.stringContaining(`${path} was encrypted with a different key; moved it to`),
    })
  })

  test('but a file that is not a database at all is left where it is', async () => {
    const root = await uncreatedWorkspaceRoot()
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'warehouse.duckdb'), 'not a database, and not a key problem either')
    await expect(openTestEngine({ root })).rejects.toThrow('not a valid DuckDB database file')
    const files = await readdir(root)
    expect(files.filter((name) => name.startsWith('warehouse.duckdb.unreadable-'))).toEqual([])
  })
})

describe('a plain warehouse', () => {
  test('still opens without a key, readable by any DuckDB', async () => {
    const root = await uncreatedWorkspaceRoot()
    const path = await closedWarehouse(root, { encryptionKey: undefined })
    const plain = await DuckDBInstance.create(path)
    plain.closeSync()
    const reopened = await openTestEngine({ root, duckdb: { encryptionKey: undefined } })
    expect(await marker(reopened)).toEqual([{ text: NEEDLE }])
    const external = await duckdbOf(reopened).select(
      `select current_setting('enable_external_access') as external`,
      1,
    )
    expect(external.rows).toEqual([{ external: false }])
  })
})

describe('file permissions', () => {
  test('a workspace the engine creates is 0700 and its databases 0600', async () => {
    const root = await uncreatedWorkspaceRoot()
    const engine = await openTestEngine({ root })
    expect(await mode(root)).toBe(0o700)
    expect(await mode(join(root, 'warehouse.duckdb'))).toBe(0o600)
    expect(await mode(join(root, 'meta.sqlite'))).toBe(0o600)
    await closeTestEngine(engine)
  })

  test('an existing workspace keeps its mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'etlo-shared-'))
    onCleanup(() => rm(root, { recursive: true, force: true }))
    // Node: mkdtemp creates directories at 0700.
    await chmod(root, 0o755)
    await openTestEngine({ root })
    expect(await mode(root)).toBe(0o755)
  })
})

describe('the limits the warehouse runs with', () => {
  test('are read back as DuckDB settled on them', async () => {
    const engine = await openTestEngine({ duckdb: { memoryLimit: '64MiB', threads: 2 } })
    expect(await duckdbOf(engine).limits()).toEqual({ memoryLimit: '64.0 MiB', threads: 2 })
  })

  test('raise the checkpoint threshold above the 16 MB sync commit size', async () => {
    const engine = await openTestEngine()
    const result = await duckdbOf(engine).select(
      `select current_setting('checkpoint_threshold') as threshold`,
      1,
    )
    expect(result.rows[0]).toEqual({ threshold: '122.0 MiB' })
  })
})

describe('the memory budget of a process with several warehouses', () => {
  test('is split evenly, in DuckDB units', () => {
    expect(divideMemoryLimit('1GB', 2)).toBe('488281KiB')
    expect(divideMemoryLimit('1.5 GiB', 3)).toBe(`${512 * 1024}KiB`)
    expect(divideMemoryLimit('300mb', 4)).toBe('73242KiB')
    expect(divideMemoryLimit('123456789', 2)).toBe('60281KiB')
    expect(divideMemoryLimit('1GB', 1)).toBe('1GB')
    expect(divideMemoryLimit('lots', 2)).toBe('lots')
  })

  test('applies to ETLO_MEMORY_LIMIT, not to an explicit limit', async () => {
    const before = process.env.ETLO_MEMORY_LIMIT
    process.env.ETLO_MEMORY_LIMIT = '256MiB'
    onCleanup(() => {
      if (before === undefined) delete process.env.ETLO_MEMORY_LIMIT
      else process.env.ETLO_MEMORY_LIMIT = before
    })
    const limit = async (settings: { warehouses?: number; memoryLimit?: string }) => {
      const engine = await openTestEngine({ duckdb: settings })
      const result = await duckdbOf(engine).select(`select current_setting('memory_limit') as memory`, 1)
      await closeTestEngine(engine)
      return result.rows[0]!.memory
    }
    expect(await limit({ warehouses: 2 })).toBe('128.0 MiB')
    expect(await limit({ warehouses: 2, memoryLimit: '64MiB' })).toBe('64.0 MiB')
    expect(await limit({})).toBe('256.0 MiB')
  })
})

describe('a query result', () => {
  test('carries a decimal as a number with its type, a UUID and a time as text, and bytes as \\x and hex', async () => {
    const result = await duckdbOf(await openTestEngine()).select(
      `select 12.50::DECIMAL(10,2) as amount, '550e8400-e29b-41d4-a716-446655440000'::UUID as id,
         unhex('005c78ff') as payload, '07:15:00.5'::TIME as due, [unhex('0a')] as payloads`,
      10,
    )
    expect(result.columns.map(({ name, type, kind }) => `${name} ${type} ${kind}`)).toEqual([
      'amount DECIMAL(10,2) number',
      'id UUID other',
      'payload BLOB other',
      'due TIME other',
      'payloads BLOB[] other',
    ])
    expect(result.rows).toEqual([
      {
        amount: 12.5,
        id: '550e8400-e29b-41d4-a716-446655440000',
        payload: '\\x005c78ff',
        due: '07:15:00.5',
        payloads: ['\\x0a'],
      },
    ])
  })
})

describe('a table fingerprint', () => {
  test('differs when a column is renamed and the rows are the same', async () => {
    const engine = await openTestEngine()
    const duckdb = duckdbOf(engine)
    await duckdb.write((conn) => conn.run('create table main.before_rename as select 1 as amount'))
    await duckdb.write((conn) => conn.run('create table main.after_rename as select 1 as revenue'))

    const before = await duckdb.fingerprint('main', 'before_rename')
    const after = await duckdb.fingerprint('main', 'after_rename')

    expect(after.digest).not.toBe(before.digest)
  })

  test('differs when a column changes type and the values hash the same', async () => {
    const engine = await openTestEngine()
    const duckdb = duckdbOf(engine)
    await duckdb.write((conn) => conn.run('create table main.as_int as select 1::integer as amount'))
    await duckdb.write((conn) => conn.run('create table main.as_big as select 1::bigint as amount'))

    const before = await duckdb.fingerprint('main', 'as_int')
    const after = await duckdb.fingerprint('main', 'as_big')

    expect(after.digest).not.toBe(before.digest)
  })
})

describe('a checkpoint', () => {
  test('is skipped, not waited for, while a query that began before the last write runs on another connection', async () => {
    const engine = await openTestEngine({ inMemory: false })
    const duckdb = duckdbOf(engine)
    await duckdb.write((conn) =>
      conn.run('create table main.read_meanwhile as select range as id from range(10)'),
    )
    const reader = await duckdb['instance'].connect()
    onCleanup(() => reader.closeSync())
    await reader.run(`use ${WAREHOUSE_CATALOG}`)
    await reader.run('begin transaction')
    await reader.run('select count(*) from main.read_meanwhile')
    await duckdb.write((conn) => conn.run('create or replace table main.read_meanwhile as select 1 as id'))

    expect(await duckdb.checkpoint()).toBe('skipped-while-a-query-ran')

    await reader.run('commit')
    expect(await duckdb.checkpoint()).toBe('checkpointed')
  })
})

describe('read connection pooling', () => {
  test('reuses a kept connection and prepares repeated SELECT statements once', async () => {
    const root = await uncreatedWorkspaceRoot()
    await mkdir(root, { recursive: true })
    const db = await DuckDB.open(join(root, 'pool.duckdb'))
    onCleanup(() => db.close())
    const instance = db['instance']
    const originalConnect = instance.connect.bind(instance)
    let connects = 0
    let prepares = 0
    instance.connect = async () => {
      connects++
      const conn = await originalConnect()
      const originalPrepare = conn.prepare.bind(conn)
      conn.prepare = (sql: string) => {
        prepares++
        return originalPrepare(sql)
      }
      return conn
    }

    for (let i = 0; i < 5; i++) {
      const result = await db.select('select $n::int as value', 10, { n: i })
      expect(result.rows).toEqual([{ value: i }])
    }

    expect(connects).toBe(1)
    expect(prepares).toBe(1)
  })

  test('closes a timed-out connection instead of returning it to the pool', async () => {
    const root = await uncreatedWorkspaceRoot()
    await mkdir(root, { recursive: true })
    const db = await DuckDB.open(join(root, 'timeout-pool.duckdb'), { queryTimeoutMs: 100 })
    onCleanup(() => db.close())
    const instance = db['instance']
    const originalConnect = instance.connect.bind(instance)
    let connects = 0
    instance.connect = async () => {
      connects++
      return originalConnect()
    }

    await expect(db.select('select count(*) from range(1000000000000)', 10)).rejects.toThrow(
      'Query stopped after 0.1s',
    )
    const after = await db.select('select 42 as answer', 10)

    expect(after.rows).toEqual([{ answer: 42 }])
    expect(connects).toBe(2)
  })

  test('runs twelve concurrent writers alongside model rebuilds and widget queries cleanly', async () => {
    const engine = await openTestEngine({ allowInconsistentState: true })
    const duckdb = duckdbOf(engine)
    const tables = Array.from({ length: 12 }, (_, i) => `src_${i}`)
    await duckdb.write(async (conn) => {
      for (const name of tables) {
        await conn.run(`create schema if not exists ${name}`)
        await conn.run(`create table ${name}.items (id int, amount double)`)
      }
    })

    const syncs = tables.map(async (name, index) => {
      for (let round = 0; round < 3; round++) {
        await duckdb.transaction(async (conn) => {
          await conn.run(`insert into ${name}.items values (${round}, ${(index + 1) * 10})`)
        })
      }
    })
    const modelBuilds = Array.from({ length: 4 }, (_, index) =>
      duckdb.stageModel(`m_${index}`, `select count(*)::int as n from src_${index}.items`),
    )
    const reads = Array.from({ length: 24 }, (_, index) =>
      duckdb.select(`select count(*)::int as n from src_${index % 12}.items`, 10),
    )

    const [, , readResults] = await Promise.all([
      Promise.all(syncs),
      Promise.all(modelBuilds),
      Promise.all(reads),
    ])
    for (const result of readResults) expect(result.columns[0]?.name).toBe('n')
    for (const name of tables) {
      const count = await duckdb.select(`select count(*)::int as n from ${name}.items`, 10)
      expect(count.rows).toEqual([{ n: 3 }])
    }
    await closeTestEngine(engine)
  })
})
