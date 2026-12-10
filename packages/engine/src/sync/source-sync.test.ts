import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  defineConnector,
  normalizeStream,
  type ConnectorContext,
  type ReplicationApproval,
  type SourceReadMessage,
  type StreamSchema,
} from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import {
  cleanup,
  connectorContext,
  duckdbOf,
  hangUntilStopped,
  inProcess,
  metaOf,
  onceForAllTests,
  openTestEngine,
  owner,
  silentLogger,
  streamRecordsOf,
  workspaceOf,
} from '../testing/harness.ts'
import { resetWarehouseAndMeta } from '../testing/sync-reset.ts'
import { StageAppender } from './chunk-append.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import { writerRows } from './duckdb-destination-fixtures.ts'
import type { RunLimits } from './limits.ts'
import { SourceSync, type SourceRun } from './source-sync.ts'

afterEach(cleanup)

const DAY_MS = 24 * 60 * 60 * 1000

type Step = SourceReadMessage | ((ctx: ConnectorContext) => Promise<void>)

const emptyScript = () => ({
  streams: [] as StreamSchema[],
  steps: [] as Step[],
  states: [] as unknown[],
  committed: [] as unknown[],
  missed: [] as string[][],
  approvals: [] as ReplicationApproval[],
  streamReads: 0,
})
const script = emptyScript()

const table = (name: string): StreamSchema => ({
  name,
  primaryKey: ['id'],
  columns: { id: 'BIGINT', title: 'VARCHAR', votes: 'BIGINT' },
  syncMode: 'incremental',
})

const connector = defineConnector({
  id: 'whole',
  name: 'Whole',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [{ key: 'changes', label: 'How changes are read', type: 'string' }],
  async discover() {
    return script.streams
  },
  async *read() {
    script.streamReads++
    yield* []
  },
  sourceRead: {
    chosenBy: { key: 'changes', value: 'replication' },
    databaseBy: [],
    ready: async () => ({ lacks: [], statements: [] }),
    cleanUp: async () => [],
    async *read(ctx, { state, committed, missedChanges, approval }) {
      script.states.push(state)
      script.missed.push(missedChanges)
      script.approvals.push(approval)
      void (async () => {
        for await (const heard of committed) script.committed.push(heard)
      })()
      for (const step of script.steps) {
        if (typeof step === 'function') await step(ctx)
        else yield step
      }
    },
  },
})

const records = (stream: string, ...rows: [number, string][]): SourceReadMessage => ({
  type: 'records',
  stream,
  records: rows.map(([id, title]) => ({ id, title })),
})

const checkpoint = (state: unknown): SourceReadMessage => ({ type: 'checkpoint', state })

const sharedEngine = onceForAllTests(() => openTestEngine({ ...inProcess([connector]) }))

async function openWith(streams: StreamSchema[], changes = 'replication', limits?: Partial<RunLimits>) {
  Object.assign(script, emptyScript(), { streams })
  const engine = limits ? await openTestEngine({ ...inProcess([connector]), limits }) : await sharedEngine()
  if (!limits) await resetWarehouseAndMeta(engine, ['db'])
  await workspaceOf(engine).saveSource({ id: 'db', name: 'DB', connector: 'whole', config: { changes } })
  return engine
}

function sync(engine: Engine, ...steps: Step[]) {
  script.steps = steps
  return engine.sync(owner, 'db')
}

async function lastStreams(engine: Engine) {
  const run = metaOf(engine)
    .syncRuns.latestRuns()
    .find((r) => r.sourceId === 'db')
  return run?.streams?.map(({ stream, status, records }) => [stream, status, records])
}

function sourceSync(engine: Engine, tuning: SourceRun['tuning']) {
  const streams = script.streams.map((s) => ({
    stream: s,
    mode: 'merge' as const,
    deletes: 'mark' as const,
    layout: normalizeStream(s),
  }))
  const run: SourceRun = {
    destination: new DuckDBDestination(duckdbOf(engine)),
    source: { id: 'db', name: 'DB', connector: 'whole', config: {} },
    connector: { readSource: (_ctx, request) => connector.sourceRead!.read(connectorContext(), request) },
    ctx: connectorContext(),
    approval: { status: 'not-approved' },
    progress: () => {},
    warned: () => {},
    tablesCommitted: async () => {},
    commitLanded: () => {},
    log: silentLogger,
    tuning,
  }
  return new SourceSync(run, streams)
}

const rowsIn = async (engine: Engine, name: string) =>
  (
    await duckdbOf(engine).rows<{ n: number }>(
      `select count(*)::int as n from duckdb_tables() where schema_name = 'db' and table_name = '${name}'`,
    )
  )[0]?.n
    ? rowsOf(engine, name)
    : []

const rowsOf = async (engine: Engine, name: string) =>
  (
    await duckdbOf(engine).rows<{ id: number; title: string }>(
      `select id::int as id, title from db.${name} order by id`,
    )
  ).map((r) => `${r.id} ${r.title}`)

const deletedIn = async (engine: Engine, name: string) =>
  (
    await duckdbOf(engine).rows<{ row: string }>(
      `select concat_ws(' ', id, title, _deleted) as row from db.${name} order by id`,
    )
  ).map(({ row }) => row)

const overwriteUser = (engine: Engine) =>
  workspaceOf(engine).saveSource({
    id: 'db',
    name: 'DB',
    connector: 'whole',
    config: { changes: 'replication' },
    streams: { user: { mode: 'overwrite' } },
  })

describe('a read for the whole source', () => {
  test('syncs every table from one read when the source asks for it, each table with its own outcome', async () => {
    const engine = await openWith([table('issue'), table('user')])

    const outcome = await sync(
      engine,
      records('issue', [1, 'first']),
      records('user', [7, 'ada']),
      checkpoint({ at: 1 }),
    )

    expect(outcome).toMatchObject({ status: 'succeeded', records: 2 })
    expect(await lastStreams(engine)).toEqual([
      ['issue', 'succeeded', 1],
      ['user', 'succeeded', 1],
    ])
    expect(await rowsOf(engine, 'issue')).toEqual(['1 first'])
    expect(await rowsOf(engine, 'user')).toEqual(['7 ada'])
    expect(script.streamReads).toBe(0)
  })

  test("reads stream by stream when the source's settings don't ask for the read for the whole source", async () => {
    const engine = await openWith([table('issue'), table('user')], 'query')

    expect(await sync(engine, records('issue', [1, 'first']), checkpoint({ at: 1 }))).toMatchObject({
      status: 'succeeded',
    })
    expect(script.streamReads).toBe(2)
    expect(script.states).toEqual([])
  })

  test('commits nothing between checkpoints, however many records arrive: they wait in the stage', async () => {
    const engine = await openWith([table('issue'), table('user')])
    const seen: number[][] = []
    const look = async () => {
      await duckdbOf(engine).write(async (conn) => {
        StageAppender.flushOpenFor(conn)
      })
      const [row] = await writerRows<{ n: number }>(
        duckdbOf(engine),
        `select count(*)::int as n from temp.main."db.issue"`,
      )
      seen.push([row?.n ?? 0, (await rowsIn(engine, 'issue')).length])
    }
    const many = Array.from({ length: 25 }, (_, i): [number, string] => [i + 1, `issue ${i + 1}`])
    script.steps = [
      records('issue', ...many.slice(0, 12)),
      records('issue', ...many.slice(12)),
      records('user', [7, 'ada']),
      look,
      checkpoint({ at: 1 }),
      look,
    ]

    await sourceSync(engine, { batch: { maxRecords: 5 } }).sync()

    const [[stagedBefore, liveBefore], after] = seen as [[number, number], [number, number]]
    expect(stagedBefore).toBeGreaterThanOrEqual(20)
    expect(liveBefore).toBe(0)
    expect(after).toEqual([0, 25])
  })

  test('a run stopped between checkpoints leaves every table at the last one, with its state', async () => {
    const engine = await openWith([table('issue'), table('user')])
    const stopping = engine.sync(owner, 'db')
    script.steps = [
      records('issue', [1, 'first']),
      records('user', [7, 'ada']),
      checkpoint({ at: 1 }),
      records('issue', [2, 'second']),
      records('user', [8, 'grace']),
      async (ctx) => {
        const hanging = hangUntilStopped(ctx)
        void engine.stopSync(owner, 'db')
        await hanging
      },
    ]

    expect(await stopping).toMatchObject({ status: 'stopped' })
    expect(await rowsOf(engine, 'issue')).toEqual(['1 first'])
    expect(await rowsOf(engine, 'user')).toEqual(['7 ada'])
    expect(await lastStreams(engine)).toEqual([
      ['issue', 'stopped', 2],
      ['user', 'stopped', 2],
    ])
    await sync(engine)
    expect(script.states).toEqual([undefined, { at: 1 }])
  })

  test('a run stopped while it waits for the connector, which then ends without an error, commits nothing past the last checkpoint and marks nothing deleted', async () => {
    const engine = await openWith([table('issue')])
    await sync(engine, records('issue', [1, 'first'], [2, 'second']), checkpoint({ at: 1 }))
    const stopping = engine.sync(owner, 'db')
    script.steps = [
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'renamed']),
      async (ctx) => {
        const stopped = new Promise((resolve) =>
          ctx.signal.addEventListener('abort', resolve, { once: true }),
        )
        void engine.stopSync(owner, 'db')
        await stopped
      },
    ]

    expect(await stopping).toMatchObject({ status: 'stopped' })
    expect(await deletedIn(engine, 'issue')).toEqual(['1 first false', '2 second false'])
  })

  test('the next run is handed the last committed state', async () => {
    const engine = await openWith([table('issue'), table('user')])

    await sync(engine, records('issue', [1, 'first']), checkpoint({ at: 1 }), checkpoint({ at: 2 }))
    await sync(engine, records('user', [7, 'ada']), checkpoint({ at: 3 }))
    await sync(engine)

    expect(script.states).toEqual([undefined, { at: 2 }, { at: 3 }])
  })

  test('tells the connector of each committed checkpoint in order, and of none that failed to commit, whose records land in no table', async () => {
    const engine = await openWith([table('issue'), table('user')])

    const outcome = await sync(
      engine,
      records('issue', [1, 'first']),
      checkpoint({ at: 1 }),
      records('user', [7, 'ada']),
      checkpoint({ at: 2 }),
      async () => {
        await duckdbOf(engine).write((conn) => conn.run('drop table db.user'))
      },
      records('issue', [2, 'second']),
      records('user', [8, 'grace']),
      checkpoint({ at: 3 }),
    )

    expect(outcome).toMatchObject({ status: 'failed' })
    expect(script.committed).toEqual([{ at: 1 }, { at: 2 }])
    expect(await rowsOf(engine, 'issue')).toEqual(['1 first'])
    await sync(engine)
    expect(script.states.at(-1)).toEqual({ at: 2 })
  })

  test('a table whose records fail alone is left out, the others land, and the run is partial', async () => {
    const engine = await openWith([table('issue'), table('user')])

    const outcome = await sync(
      engine,
      records('issue', [1, 'first']),
      { type: 'records', stream: 'user', records: [{ title: 'nobody' }] },
      records('user', [7, 'ada']),
      records('issue', [2, 'second']),
      checkpoint({ at: 1 }),
    )

    expect(outcome).toMatchObject({ status: 'partial' })
    expect(outcome.error).toStartWith('user failed: ')
    expect(await rowsOf(engine, 'issue')).toEqual(['1 first', '2 second'])
    expect(await rowsIn(engine, 'user')).toEqual([])
    expect(await lastStreams(engine)).toEqual([
      ['issue', 'succeeded', 2],
      ['user', 'failed', 0],
    ])
    const kept = await streamRecordsOf(engine).of('db')
    expect(kept.map(({ stream, failuresInRow }) => [stream, failuresInRow])).toEqual([
      ['issue', 0],
      ['user', 1],
    ])
    const status = (await engine.sourceStatuses(owner)).find((source) => source.id === 'db')
    expect(status?.streamHealth.map(({ stream, health }) => [stream, health])).toEqual([
      ['issue', 'fresh'],
      ['user', 'behind'],
    ])
  })

  test('a table that failed alone is named to the next runs as having missed changes, until one lands it', async () => {
    const engine = await openWith([table('issue'), table('user')])

    await sync(
      engine,
      { type: 'records', stream: 'user', records: [{ title: 'nobody' }] },
      records('issue', [1, 'first']),
      checkpoint({ at: 1 }),
    )
    const broken = await sync(engine, checkpoint({ at: 2 }), async () => {
      throw new Error('the connection dropped')
    })
    expect(broken.status).toBe('failed')
    const landed = await sync(engine, records('user', [7, 'ada']), checkpoint({ at: 3 }))
    await sync(engine)

    expect(landed.status).toBe('succeeded')
    expect(script.missed).toEqual([[], ['user'], ['user'], []])
  })

  test('a table the connector says is unavailable fails alone with that reason, and the others land', async () => {
    const gone = { ...table('user'), columns: {}, primaryKey: [], unavailable: 'Postgres has no table user' }
    const engine = await openWith([table('issue'), gone])

    const outcome = await sync(engine, records('issue', [1, 'first']), checkpoint({ at: 1 }))

    expect(outcome).toMatchObject({ status: 'partial', error: 'user failed: Postgres has no table user' })
    expect(await rowsOf(engine, 'issue')).toEqual(['1 first'])
    expect(await lastStreams(engine)).toEqual([
      ['issue', 'succeeded', 1],
      ['user', 'failed', 0],
    ])
  })

  test('is not stalled while it says it waits, and stalls every table once it stops saying so', async () => {
    const engine = await openWith([table('issue'), table('user')], 'replication', {
      stallAfterMs: 80,
      checkEveryMs: 10,
    })
    const waitsSaying = async (ctx: ConnectorContext) => {
      for (let beat = 0; beat < 5; beat++) {
        ctx.waitingUntil?.(Date.now() + 60)
        // oxlint-disable-next-line etlo/no-sleep-in-tests -- the connector's wait for its server's next change
        await Bun.sleep(30)
      }
    }

    const waited = await sync(engine, records('issue', [1, 'first']), waitsSaying, checkpoint({ at: 1 }))
    const hung = await sync(engine, records('user', [7, 'ada']), (ctx) => hangUntilStopped(ctx))

    expect(waited).toMatchObject({ status: 'succeeded' })
    expect(hung).toMatchObject({ status: 'failed', error: expect.stringContaining('no progress for 80 ms') })
    expect(await lastStreams(engine)).toEqual([
      ['issue', 'failed', 0],
      ['user', 'failed', 1],
    ])
  })

  test('lands tombstones, merges and misfits as a stream read does', async () => {
    const engine = await openWith([table('issue')])

    await sync(engine, records('issue', [1, 'first'], [2, 'second']), checkpoint({ at: 1 }))
    const outcome = await sync(
      engine,
      records('issue', [1, 'renamed']),
      { type: 'records', stream: 'issue', records: [{ id: 2, title: 'second', _deleted: true }] },
      { type: 'records', stream: 'issue', records: [{ id: 3, title: 'third', votes: 'many' }] },
      checkpoint({ at: 2 }),
    )

    expect(outcome).toMatchObject({ status: 'succeeded', errorRows: 1 })
    const rows = await duckdbOf(engine).rows<{ row: string }>(
      `select concat_ws(' ', id, title, votes, _deleted, _sync_errors) as row from db.issue order by id`,
    )
    expect(rows.map(({ row }) => row)).toEqual([
      '1 renamed false',
      '2 second true',
      '3 third false [{"column":"votes","value":"many","error":"BIGINT: not a number"}]',
    ])
  })

  test('a table the read snapshots has its rows that the snapshot left out marked deleted, the others untouched', async () => {
    const engine = await openWith([table('issue'), table('user')])
    await sync(
      engine,
      records('issue', [1, 'first'], [2, 'second'], [3, 'third']),
      records('user', [7, 'ada'], [8, 'grace']),
      checkpoint({ at: 1 }),
    )

    const outcome = await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'first'], [3, 'renamed']),
      records('user', [7, 'ada']),
      checkpoint({ at: 2 }),
    )

    expect(outcome).toMatchObject({ status: 'succeeded' })
    expect(await deletedIn(engine, 'issue')).toEqual(['1 first false', '2 second true', '3 renamed false'])
    expect(await deletedIn(engine, 'user')).toEqual(['7 ada false', '8 grace false'])
  })

  test('a snapshot resumed from a checkpoint keeps the keys the stopped run read, so only rows neither read are marked deleted', async () => {
    const engine = await openWith([table('issue')])
    await sync(engine, records('issue', [1, 'a'], [2, 'b'], [3, 'c']), checkpoint({ at: 1 }))
    const stopped = await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'a']),
      checkpoint({ at: 2 }),
      async () => {
        throw new Error('the connection dropped')
      },
    )
    expect(stopped.status).toBe('failed')

    await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'checkpoint' },
      records('issue', [3, 'c']),
      checkpoint({ at: 3 }),
    )

    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b true', '3 c false'])
  })

  test('a snapshot that ends inside the read marks its unseen rows deleted with the next checkpoint, so a run stopped after it loses no delete', async () => {
    const engine = await openWith([table('issue')])
    await sync(engine, records('issue', [1, 'a'], [2, 'b'], [3, 'c']), checkpoint({ at: 1 }))

    const stopped = await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'a']),
      { type: 'snapshot-end', stream: 'issue' },
      checkpoint({ at: 2, issue: 'following' }),
      records('issue', [4, 'd']),
      async () => {
        throw new Error('the connection dropped')
      },
    )

    expect(stopped.status).toBe('failed')
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b true', '3 c true'])
    await sync(engine, records('issue', [4, 'd']), checkpoint({ at: 3, issue: 'following' }))
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b true', '3 c true', '4 d false'])
  })

  test('a snapshot that reads no row marks every row deleted, since a database table read whole is empty', async () => {
    const engine = await openWith([table('issue')])
    await sync(engine, records('issue', [1, 'a'], [2, 'b']), checkpoint({ at: 1 }))

    const outcome = await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      checkpoint({ at: 2 }),
    )

    expect(outcome).toMatchObject({ status: 'succeeded' })
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a true', '2 b true'])
  })

  test('a snapshot resumed without the keys an earlier run read marks nothing deleted and says why', async () => {
    const engine = await openWith([table('issue')])
    await sync(engine, records('issue', [1, 'a'], [2, 'b']), checkpoint({ at: 1 }))

    const outcome = await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'checkpoint' },
      records('issue', [2, 'b']),
      checkpoint({ at: 2 }),
    )

    expect(outcome).toMatchObject({ status: 'succeeded' })
    expect(outcome.warnings).toEqual([expect.stringContaining('issue: read again by snapshot from where')])
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b false'])
  })

  test('a part of a table the read starts on says which table it reads, and how far, part by part', async () => {
    const engine = await openWith([table('issue'), table('user')], 'replication', { progressEveryMs: 0 })
    const shown: string[] = []
    engine.subscribe(owner, (event) => {
      if (event.type === 'sync' && event.partition) {
        shown.push(
          `${event.stream} ${event.partition.number} of ${event.partition.total} ${event.partition.kind}`,
        )
      }
    })
    const part = (stream: string, number: number) => async (ctx: ConnectorContext) => {
      ctx.trace?.({ type: 'partition', stream, number, total: 2, kind: 'part' })
    }

    const outcome = await sync(
      engine,
      part('issue', 1),
      records('issue', [1, 'a']),
      part('issue', 2),
      records('issue', [2, 'b']),
      part('user', 1),
      records('user', [7, 'ada']),
      checkpoint({ at: 1 }),
    )

    expect(outcome).toMatchObject({ status: 'succeeded' })
    expect([...new Set(shown)]).toEqual(['issue 1 of 2 part', 'issue 2 of 2 part', 'user 1 of 2 part'])
  })

  test('a warning the read sends is the run’s once, and the source shows it after the run', async () => {
    const engine = await openWith([table('issue'), table('user')])
    const warning: SourceReadMessage = { type: 'warning', message: 'The server dropped the slot' }

    const outcome = await sync(engine, warning, records('issue', [1, 'a']), warning, checkpoint({ at: 1 }))

    expect(outcome).toMatchObject({ status: 'succeeded', warnings: ['The server dropped the slot'] })
    const status = (await engine.sourceStatuses(owner)).find((source) => source.id === 'db')
    expect(status?.lastRun?.warnings).toEqual(['The server dropped the slot'])
  })

  test("refuses to read when a table's mode changed, since one table can't be rebuilt from the source's checkpoint", async () => {
    const engine = await openWith([table('issue'), table('user')])
    await sync(engine, records('issue', [1, 'first']), checkpoint({ at: 1 }))
    await workspaceOf(engine).saveSource({
      id: 'db',
      name: 'DB',
      connector: 'whole',
      config: { changes: 'replication' },
      streams: { user: { mode: 'append' } },
    })

    const outcome = await sync(engine, records('user', [7, 'ada']), checkpoint({ at: 2 }))

    expect(outcome).toMatchObject({ status: 'failed' })
    expect(outcome.error).toContain(
      "streams.user: its tables were built in merge mode, and a read for the whole source can't rebuild one table",
    )
    expect(script.states).toEqual([undefined])
    expect(await rowsOf(engine, 'issue')).toEqual(['1 first'])
  })

  test('a table read in full every few days is named to the connector once that many days passed since its last snapshot ended, and not again until they pass again', async () => {
    const weekly: StreamSchema = { ...table('issue'), snapshotEveryDays: 7 }
    const engine = await openWith([weekly, table('user')])
    const snapshot = (...rows: [number, string][]): Step[] => [
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', ...rows),
      { type: 'snapshot-end', stream: 'issue' },
    ]
    await sync(engine, ...snapshot([1, 'a'], [2, 'b']), checkpoint({ at: 1 }))
    setSystemTime(Date.now() + 6 * DAY_MS)
    await sync(engine, checkpoint({ at: 2 }))
    setSystemTime(Date.now() + DAY_MS)
    await sync(engine, ...snapshot([1, 'a']), checkpoint({ at: 3 }))
    await sync(engine, checkpoint({ at: 4 }))

    expect(script.missed).toEqual([[], [], ['issue'], []])
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b true'])
  })

  test('a due table whose snapshot inside the read stopped after a committed chunk is not named again, so the connector resumes it, and is named once one that committed nothing stopped', async () => {
    const weekly: StreamSchema = { ...table('issue'), snapshotEveryDays: 7 }
    const engine = await openWith([weekly])
    const failed = async () => {
      throw new Error('the connection dropped')
    }
    await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'a'], [2, 'b'], [3, 'c']),
      { type: 'snapshot-end', stream: 'issue' },
      checkpoint({ at: 1 }),
    )
    setSystemTime(Date.now() + 8 * DAY_MS)
    await sync(engine, { type: 'snapshot', stream: 'issue', from: 'start' }, failed)
    await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'a']),
      checkpoint({ at: 2 }),
      failed,
    )
    await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'checkpoint' },
      records('issue', [3, 'c']),
      { type: 'snapshot-end', stream: 'issue' },
      checkpoint({ at: 3 }),
    )

    expect(script.missed).toEqual([[], ['issue'], ['issue'], []])
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b true', '3 c false'])
  })

  test('a table resynced is named to the connector until a snapshot of it ends inside the read, which marks the rows it did not send deleted', async () => {
    const engine = await openWith([table('issue'), table('user')])
    const snapshot = (...rows: [number, string][]): Step[] => [
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', ...rows),
      { type: 'snapshot-end', stream: 'issue' },
    ]
    await sync(engine, ...snapshot([1, 'a'], [2, 'b']), records('user', [1, 'ada']), checkpoint({ at: 1 }))
    await sync(engine, checkpoint({ at: 2 }))

    script.steps = [checkpoint({ at: 3 })]
    expect(await engine.resync(owner, 'db', { stream: 'issue' })).toEqual({ streams: ['issue'] })
    await engine.sync(owner, 'db')
    await sync(engine, ...snapshot([1, 'a']), checkpoint({ at: 4 }))
    await sync(engine, checkpoint({ at: 5 }))

    expect(script.missed).toEqual([[], [], ['issue'], ['issue'], []])
    expect(script.states.at(-2)).toEqual({ at: 3 })
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b true'])
    expect(await deletedIn(engine, 'user')).toEqual(['1 ada false'])
  })

  test('a table in append resynced is named to the connector too, until a snapshot of it ends inside the read', async () => {
    const engine = await openWith([table('user')])
    await workspaceOf(engine).saveSource({
      id: 'db',
      name: 'DB',
      connector: 'whole',
      config: { changes: 'replication' },
      streams: { user: { mode: 'append' } },
    })
    const snapshot: Step[] = [
      { type: 'snapshot', stream: 'user', from: 'start' },
      records('user', [1, 'ada']),
      { type: 'snapshot-end', stream: 'user' },
    ]
    await sync(engine, ...snapshot, checkpoint({ at: 1 }))
    const before = script.missed.length

    script.steps = [...snapshot, checkpoint({ at: 2 })]
    await engine.resync(owner, 'db', { stream: 'user' })
    await engine.sync(owner, 'db')
    await sync(engine, checkpoint({ at: 3 }))

    expect(script.missed.slice(before)).toEqual([['user'], []])
  })

  test('a table in append that the connector reads whole without ending a snapshot is named once for its resync, not on every run after', async () => {
    const engine = await openWith([table('user')])
    await workspaceOf(engine).saveSource({
      id: 'db',
      name: 'DB',
      connector: 'whole',
      config: { changes: 'replication' },
      streams: { user: { mode: 'append' } },
    })
    const readWhole: Step[] = [
      { type: 'snapshot', stream: 'user', from: 'start' },
      records('user', [1, 'ada']),
    ]
    await sync(engine, ...readWhole, checkpoint({ at: 1 }))
    const before = script.missed.length

    script.steps = [...readWhole, checkpoint({ at: 2 })]
    await engine.resync(owner, 'db', { stream: 'user' })
    await engine.sync(owner, 'db')
    await sync(engine, ...readWhole, checkpoint({ at: 3 }))

    expect(script.missed.slice(before)).toEqual([['user'], []])
  })

  test('a resync asked while an earlier snapshot of the table stopped part-way names the table again, so the connector starts over instead of resuming that snapshot', async () => {
    const weekly: StreamSchema = { ...table('issue'), snapshotEveryDays: 7 }
    const engine = await openWith([weekly])
    const failed = async () => {
      throw new Error('the connection dropped')
    }
    await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'a'], [2, 'b'], [3, 'c']),
      { type: 'snapshot-end', stream: 'issue' },
      checkpoint({ at: 1 }),
    )
    setSystemTime(Date.now() + 8 * DAY_MS)
    await sync(
      engine,
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [3, 'c']),
      checkpoint({ at: 2 }),
      failed,
    )

    script.steps = [
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'a']),
      { type: 'snapshot-end', stream: 'issue' },
      checkpoint({ at: 3 }),
    ]
    await engine.resync(owner, 'db', { stream: 'issue' })
    await engine.sync(owner, 'db')

    expect(script.missed.at(-1)).toEqual(['issue'])
    expect(await deletedIn(engine, 'issue')).toEqual(['1 a false', '2 b true', '3 c true'])
  })

  test('a table in overwrite is named to the connector as having missed changes on every run, so it is read whole each time', async () => {
    const engine = await openWith([table('issue'), table('user')])
    await overwriteUser(engine)
    await sync(engine, records('user', [7, 'ada']), checkpoint({ at: 1 }))
    await sync(engine, records('user', [7, 'ada']), checkpoint({ at: 2 }))

    expect(script.missed).toEqual([['user'], ['user']])
    expect(await rowsOf(engine, 'user')).toEqual(['7 ada'])
  })

  test('a table in overwrite read by snapshot from the start shows only what the snapshot read, not the records sent before it', async () => {
    const engine = await openWith([table('user')])
    await overwriteUser(engine)

    await sync(
      engine,
      { type: 'snapshot', stream: 'user', from: 'start' },
      records('user', [7, 'ada'], [8, 'grace']),
      checkpoint({ at: 1 }),
      records('user', [9, 'alan']),
      checkpoint({ at: 2 }),
      { type: 'snapshot', stream: 'user', from: 'start' },
      records('user', [7, 'ada']),
      checkpoint({ at: 3 }),
    )

    expect(await rowsOf(engine, 'user')).toEqual(['7 ada'])
  })

  test('a table in overwrite read by snapshot from the start right after records, with no checkpoint between, shows only what the snapshot read', async () => {
    const engine = await openWith([table('user')])
    await overwriteUser(engine)

    await sync(
      engine,
      records('user', [9, 'alan']),
      { type: 'snapshot', stream: 'user', from: 'start' },
      records('user', [7, 'ada']),
      checkpoint({ at: 1 }),
    )

    expect(await rowsOf(engine, 'user')).toEqual(['7 ada'])
  })

  test('a record sent right before a snapshot from the start, with no checkpoint between, is not one the snapshot saw', async () => {
    const engine = await openWith([table('issue')])
    await sync(engine, records('issue', [1, 'first'], [2, 'second']), checkpoint({ at: 1 }))

    await sync(
      engine,
      records('issue', [2, 'renamed']),
      { type: 'snapshot', stream: 'issue', from: 'start' },
      records('issue', [1, 'first']),
      { type: 'snapshot-end', stream: 'issue' },
      checkpoint({ at: 2 }),
    )

    expect(await deletedIn(engine, 'issue')).toEqual(['1 first false', '2 renamed true'])
  })

  test('a table whose column type or key changed is rebuilt from a read named to the connector as having missed changes, and the others carry on', async () => {
    const engine = await openWith([table('issue'), table('user')])
    await sync(
      engine,
      records('issue', [1, 'first'], [2, 'second']),
      records('user', [7, 'ada']),
      checkpoint({ at: 1 }),
    )
    const retyped: StreamSchema = {
      ...table('issue'),
      columns: { ...table('issue').columns, votes: 'VARCHAR' },
      onShapeChange: 'read-again',
    }
    script.streams = [retyped, table('user')]

    const outcome = await sync(
      engine,
      records('issue', [2, 'second again']),
      records('user', [8, 'bo']),
      checkpoint({ at: 2 }),
    )

    expect(outcome.status).toBe('succeeded')
    expect(script.missed).toEqual([[], ['issue']])
    expect(await rowsOf(engine, 'issue')).toEqual(['2 second again'])
    expect(await rowsOf(engine, 'user')).toEqual(['7 ada', '8 bo'])
    const [votes] = await duckdbOf(engine).rows<{ type: string }>(
      `select data_type as type from information_schema.columns where table_schema = 'db' and table_name = 'issue' and column_name = 'votes'`,
    )
    expect(votes).toEqual({ type: 'VARCHAR' })
    const [run] = await engine.syncHistory(owner, 'db', 1)
    expect(run?.notes).toContainEqual(expect.stringContaining('issue'))

    await sync(engine, records('issue', [3, 'third']), checkpoint({ at: 3 }))
    expect(script.missed.at(-1)).toEqual([])
  })
})
